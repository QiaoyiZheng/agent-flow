// afd: agent-flow's terminal daemon. One per machine. It owns the terminals (PTYs) and their arrangement
// (workspaces → tabs → split panes) and nothing else: no agents, no teams, no UI. The af server is one client;
// the daemon outlives it, so terminals and what runs in them survive a server restart.
//
// Per pane: a shell on a PTY, and a headless terminal emulator fed with the same bytes. The emulator is what
// answers "what is on screen" (reads, snapshots for a viewer that attaches) and the terminal queries programs
// send (cursor position, device attributes). A viewer gets a snapshot (screen, history, modes) and then the
// pane's raw output; it keeps the scrollback itself.
//
// Wire: newline-delimited JSON on a Unix socket.
//   request   {id, m, p}            reply  {id, r} | {id, e: {code, message}}
//   stream    {s: <stream id>, t: "data", b: <base64>, cols, rows, full?} | {s, t: "closed", reason?}
//   event     {ev: "changed"}       (after `subscribe`; any change of workspaces, tabs, panes, layouts, titles)

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal as HeadlessTerminal } from "@xterm/headless";
import { keyBytes } from "./keys.ts";

export const AFD_VERSION = 1;

type Split = "right" | "down";
type LayoutNode = { type: "split"; direction: Split; ratio: number; first: LayoutNode; second: LayoutNode } | { type: "pane"; paneId: string };

interface Viewer {
  sid: string;
  conn: Conn;
  mode: "control" | "observe";
  cols: number;
  rows: number;
  /** Output that arrived after it attached and before its snapshot went out. */
  pending?: Uint8Array[];
}

interface Pane {
  id: string;
  tabId: string;
  workspaceId: string;
  /** The folder its shell started in; `liveCwd` is where its foreground process is now. */
  cwd: string;
  liveCwd?: string;
  cwdFor?: string;
  label?: string;
  agentName?: string;
  env: Record<string, string>;
  proc?: ReturnType<typeof Bun.spawn>;
  pty?: { write(data: string | Uint8Array): void; resize(cols: number, rows: number): void; close(): void };
  vt: HeadlessTerminal;
  ser: SerializeAddon;
  title?: string;
  /** Counts output chunks: a reader knows the screen changed. */
  seq: number;
  /** Counts what was typed into it. */
  inputSeq: number;
  cols: number;
  rows: number;
  viewers: Set<Viewer>;
  controller?: Viewer;
  out: Uint8Array[];
  flush?: ReturnType<typeof setTimeout>;
  savedSeq: number;
}

interface Tab {
  id: string;
  workspaceId: string;
  label: string;
  number: number;
  root: LayoutNode;
}

interface Workspace {
  id: string;
  label: string;
  number: number;
  activeTabId?: string;
  nextTab: number;
  nextPane: number;
}

interface Conn {
  write(line: string): void;
  subscribed: boolean;
  streams: Map<string, { pane: Pane; viewer: Viewer }>;
}

class AfdError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const SHELLS = new Set(["zsh", "bash", "sh", "dash", "fish", "ksh", "tcsh", "csh", "nu", "login"]);
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;
const SCROLLBACK = 5000;

interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  tpgid: number;
  args: string;
}

export class Daemon {
  private workspaces = new Map<string, Workspace>();
  private tabs = new Map<string, Tab>();
  private panes = new Map<string, Pane>();
  private nextWorkspace = 1;
  private conns = new Set<Conn>();
  private stateFile: string;
  private snapDir: string;
  private runDir: string;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private changeTimer?: ReturnType<typeof setTimeout>;
  private snapTimer?: ReturnType<typeof setInterval>;
  private ps?: { at: number; rows: Map<number, ProcRow> };
  private stopping = false;

  constructor(
    readonly dir: string,
    /** The shell of a pane (default: the user's, as a login shell). */
    private shell: string[] = [process.env.SHELL || "/bin/sh", "-l"],
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.stateFile = join(dir, "state.json");
    this.snapDir = join(dir, "snap");
    this.runDir = join(dir, "run");
    mkdirSync(this.snapDir, { recursive: true });
    mkdirSync(this.runDir, { recursive: true });
    this.restore();
    this.snapTimer = setInterval(() => this.saveSnaps(), 30_000);
  }

  // -------------------------------------------------------------------------------------------
  // state on disk: the arrangement, and each pane's screen (for after a restart of the daemon)

  private save() {
    if (this.saveTimer || this.stopping) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.saveNow();
    }, 200);
  }

  private saveNow() {
    const state = {
      version: AFD_VERSION,
      nextWorkspace: this.nextWorkspace,
      workspaces: [...this.workspaces.values()],
      tabs: [...this.tabs.values()],
      panes: [...this.panes.values()].map((p) => ({ id: p.id, tabId: p.tabId, workspaceId: p.workspaceId, cwd: p.liveCwd ?? p.cwd, label: p.label, agentName: p.agentName, env: p.env, title: p.title })),
    };
    try {
      writeFileSync(`${this.stateFile}.tmp`, JSON.stringify(state, null, 2));
      Bun.spawnSync(["mv", "-f", `${this.stateFile}.tmp`, this.stateFile]);
    } catch {}
  }

  private snapFile = (pane: string) => join(this.snapDir, `${pane.replace(/[^\w-]/g, "_")}.ansi`);

  private saveSnaps() {
    for (const p of this.panes.values()) {
      if (p.savedSeq === p.seq) continue;
      p.savedSeq = p.seq;
      try {
        // the normal screen and its history only: a full-screen program's picture means nothing in a new shell
        writeFileSync(this.snapFile(p.id), p.ser.serialize({ scrollback: 1000, excludeAltBuffer: true, excludeModes: true }));
      } catch {}
    }
  }

  /** After a restart of the daemon: the same workspaces, tabs and panes, each with a new shell in its folder. */
  private restore() {
    if (!existsSync(this.stateFile)) return;
    let s: any;
    try {
      s = JSON.parse(readFileSync(this.stateFile, "utf8"));
    } catch {
      return;
    }
    this.nextWorkspace = s.nextWorkspace ?? 1;
    for (const w of s.workspaces ?? []) this.workspaces.set(w.id, w);
    for (const t of s.tabs ?? []) this.tabs.set(t.id, t);
    for (const rec of s.panes ?? []) {
      if (!this.tabs.has(rec.tabId)) continue;
      const cwd = existsSync(rec.cwd) ? rec.cwd : homedir();
      const p = this.makePane(rec.id, rec.tabId, rec.workspaceId, cwd, rec.env ?? {}, rec.label);
      p.agentName = rec.agentName;
      try {
        const snap = readFileSync(this.snapFile(rec.id), "utf8");
        if (snap) p.vt.write(`${snap}\r\n\x1b[2m— restored after a restart; what ran here has ended —\x1b[0m\r\n`);
      } catch {}
      this.spawnShell(p);
    }
    // tabs and workspaces whose panes could not be made again
    for (const t of [...this.tabs.values()]) if (![...this.panes.values()].some((p) => p.tabId === t.id)) this.tabs.delete(t.id);
    for (const w of [...this.workspaces.values()]) if (![...this.tabs.values()].some((t) => t.workspaceId === w.id)) this.workspaces.delete(w.id);
  }

  // -------------------------------------------------------------------------------------------
  // panes

  private makePane(id: string, tabId: string, workspaceId: string, cwd: string, env: Record<string, string>, label?: string): Pane {
    const vt = new HeadlessTerminal({ cols: DEFAULT_COLS, rows: DEFAULT_ROWS, scrollback: SCROLLBACK, allowProposedApi: true });
    const ser = new SerializeAddon();
    vt.loadAddon(ser as any);
    const p: Pane = { id, tabId, workspaceId, cwd, env, label, vt, ser, seq: 0, inputSeq: 0, cols: DEFAULT_COLS, rows: DEFAULT_ROWS, viewers: new Set(), out: [], savedSeq: 0 };
    vt.onTitleChange((t) => {
      if (p.title === t) return;
      p.title = t;
      this.changed();
    });
    // the emulator answers the queries programs send (cursor position, device attributes, colours)
    vt.onData((d) => p.pty?.write(d));
    this.panes.set(id, p);
    return p;
  }

  private spawnShell(p: Pane) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      // another multiplexer's or another pane's identity is not this pane's
      if (v === undefined || /^(HERDR_|TMUX|STY$|AF_TEAM$|AF_AGENT$|AF_PANE_ID$|AF_OUT$|AF_SECOND_SERVER$|AF_BACKEND$|ORCA_|CLAUDECODE$|CLAUDE_CODE_|CODEX_SANDBOX)/.test(k)) continue;
      env[k] = v;
    }
    Object.assign(env, { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "agent-flow", AF_PANE_ID: p.id, HERDR_PANE_ID: p.id }, p.env);
    const proc = Bun.spawn(this.shell, {
      cwd: existsSync(p.cwd) ? p.cwd : homedir(),
      env,
      terminal: {
        cols: p.cols,
        rows: p.rows,
        data: (_t: unknown, data: Uint8Array) => this.onOutput(p, data),
      },
    } as any);
    p.proc = proc;
    p.pty = (proc as any).terminal;
    void proc.exited.then(() => {
      if (p.proc !== proc || this.stopping) return;
      // its shell ended (exit, Ctrl+D): the pane closes, as in any terminal
      this.removePane(p, "the shell exited");
    });
  }

  private onOutput(p: Pane, data: Uint8Array) {
    const copy = data.slice();
    p.seq++;
    p.vt.write(copy);
    if (!p.viewers.size) return;
    p.out.push(copy);
    // a few milliseconds of output go out as one message
    p.flush ??= setTimeout(() => {
      p.flush = undefined;
      const chunks = p.out;
      p.out = [];
      if (!chunks.length) return;
      const all = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
      const b = Buffer.from(all).toString("base64");
      for (const v of p.viewers) {
        if (v.pending) v.pending.push(all);
        else v.conn.write(JSON.stringify({ s: v.sid, t: "data", b, cols: p.cols, rows: p.rows }));
      }
    }, 4);
  }

  private resize(p: Pane, cols: number, rows: number) {
    cols = Math.max(20, Math.min(500, Math.floor(cols)));
    rows = Math.max(5, Math.min(300, Math.floor(rows)));
    if (p.cols === cols && p.rows === rows) return;
    p.cols = cols;
    p.rows = rows;
    p.vt.resize(cols, rows);
    try {
      p.pty?.resize(cols, rows);
    } catch {}
  }

  private write(p: Pane, data: string | Uint8Array) {
    if (!p.pty) throw new AfdError("pane_exited", `pane ${p.id} has no shell`);
    p.inputSeq++;
    p.pty.write(data);
  }

  private pane(id: unknown): Pane {
    const p = this.panes.get(String(id));
    if (!p) throw new AfdError("pane_not_found", `no pane ${id}`);
    return p;
  }

  private removePane(p: Pane, reason: string) {
    if (!this.panes.delete(p.id)) return;
    for (const v of p.viewers) {
      v.conn.write(JSON.stringify({ s: v.sid, t: "closed", reason }));
      v.conn.streams.delete(v.sid);
    }
    p.viewers.clear();
    clearTimeout(p.flush);
    const proc = p.proc;
    p.proc = undefined;
    try {
      p.pty?.close();
    } catch {}
    p.pty = undefined;
    if (proc) {
      // the shell and what it started: its jobs are in process groups of their own, all in its session
      this.killTree(proc.pid);
    }
    p.vt.dispose();
    rmSync(this.snapFile(p.id), { force: true });
    const tab = this.tabs.get(p.tabId);
    if (tab) {
      const drop = (n: LayoutNode): LayoutNode | undefined => {
        if (n.type === "pane") return n.paneId === p.id ? undefined : n;
        const a = drop(n.first);
        const b = drop(n.second);
        return a && b ? { ...n, first: a, second: b } : (a ?? b);
      };
      const root = drop(tab.root);
      if (root) tab.root = root;
      else this.removeTab(tab);
    }
    this.changed();
  }

  private killTree(pid: number) {
    const rows = this.procs(true);
    const kids = (id: number): number[] => [...rows.values()].filter((r) => r.ppid === id).flatMap((r) => [...kids(r.pid), r.pid]);
    const all = [...kids(pid), pid];
    for (const id of all) {
      try {
        process.kill(id, "SIGHUP");
      } catch {}
    }
    setTimeout(() => {
      for (const id of all) {
        try {
          process.kill(id, "SIGKILL");
        } catch {}
      }
    }, 1500);
  }

  private removeTab(tab: Tab) {
    if (!this.tabs.delete(tab.id)) return;
    for (const p of [...this.panes.values()]) if (p.tabId === tab.id) this.removePane(p, "its tab was closed");
    const ws = this.workspaces.get(tab.workspaceId);
    if (!ws) return;
    const left = [...this.tabs.values()].filter((t) => t.workspaceId === ws.id);
    if (!left.length) this.workspaces.delete(ws.id);
    else if (ws.activeTabId === tab.id) ws.activeTabId = left[0]!.id;
  }

  private changed() {
    this.save();
    this.changeTimer ??= setTimeout(() => {
      this.changeTimer = undefined;
      for (const c of this.conns) if (c.subscribed) c.write('{"ev":"changed"}');
    }, 30);
  }

  // -------------------------------------------------------------------------------------------
  // processes

  /** Every process, from one `ps` (kept for a moment: a snapshot asks once for all panes). */
  private procs(fresh = false): Map<number, ProcRow> {
    if (!fresh && this.ps && Date.now() - this.ps.at < 700) return this.ps.rows;
    const rows = new Map<number, ProcRow>();
    const r = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,pgid=,tpgid=,args="], { stdout: "pipe", stderr: "ignore" });
    for (const line of r.stdout.toString().split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(.*)$/);
      if (m) rows.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), tpgid: Number(m[4]), args: m[5]! });
    }
    this.ps = { at: Date.now(), rows };
    return rows;
  }

  /** The pane's foreground processes: those of the process group its terminal has in front (its shell, at a prompt). */
  private foreground(p: Pane, rows = this.procs()): { pid: number; argv: string[] }[] {
    const shell = p.proc ? rows.get(p.proc.pid) : undefined;
    if (!shell) return [];
    return [...rows.values()]
      .filter((r) => r.pgid === shell.tpgid)
      .sort((a, b) => a.pid - b.pid)
      .map((r) => ({ pid: r.pid, argv: r.args.split(/\s+/).filter(Boolean) }));
  }

  private onlyShell(fg: { argv: string[] }[]) {
    return fg.length > 0 && fg.every((f) => SHELLS.has((f.argv[0] ?? "").replace(/^-/, "").split("/").at(-1)!));
  }

  /** Where each process is (its working folder), for many at once. */
  private cwds(pids: number[]): Map<number, string> {
    const out = new Map<number, string>();
    if (!pids.length) return out;
    if (process.platform === "linux") {
      for (const pid of pids) {
        const r = Bun.spawnSync(["readlink", `/proc/${pid}/cwd`], { stdout: "pipe", stderr: "ignore" });
        const dir = r.stdout.toString().trim();
        if (dir) out.set(pid, dir);
      }
      return out;
    }
    const r = Bun.spawnSync(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], { stdout: "pipe", stderr: "ignore" });
    let pid = 0;
    for (const line of r.stdout.toString().split("\n")) {
      if (line[0] === "p") pid = Number(line.slice(1));
      else if (line[0] === "n" && pid) out.set(pid, line.slice(1));
    }
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // reading a screen

  /** One row of the emulator's buffer as text with its colour codes (each attribute its own sequence). */
  private ansiRow(p: Pane, y: number): string {
    const line = p.vt.buffer.active.getLine(y);
    if (!line) return "";
    let out = "";
    let was = "";
    const cell = line.getCell(0)!;
    let end = line.length;
    // cells never written to, and plain spaces, at the end are left out; a no-break space is text (claude's prompt
    // is "❯" and one of them)
    const blank = (ch: string) => ch === "" || ch === " ";
    while (end > 0 && blank(line.getCell(end - 1, cell)?.getChars() ?? "") && !cell.getBgColorMode() && !cell.isInverse()) end--;
    for (let x = 0; x < end; x++) {
      const c = line.getCell(x, cell);
      if (!c || c.getWidth() === 0) continue;
      const sgr: string[] = [];
      if (c.isBold()) sgr.push("1");
      if (c.isDim()) sgr.push("2");
      if (c.isItalic()) sgr.push("3");
      if (c.isUnderline()) sgr.push("4");
      if (c.isInverse()) sgr.push("7");
      if (c.isFgRGB()) sgr.push(`38;2;${(c.getFgColor() >> 16) & 255};${(c.getFgColor() >> 8) & 255};${c.getFgColor() & 255}`);
      else if (c.isFgPalette()) sgr.push(c.getFgColor() < 8 ? `${30 + c.getFgColor()}` : c.getFgColor() < 16 ? `${90 + c.getFgColor() - 8}` : `38;5;${c.getFgColor()}`);
      if (c.isBgRGB()) sgr.push(`48;2;${(c.getBgColor() >> 16) & 255};${(c.getBgColor() >> 8) & 255};${c.getBgColor() & 255}`);
      else if (c.isBgPalette()) sgr.push(c.getBgColor() < 8 ? `${40 + c.getBgColor()}` : c.getBgColor() < 16 ? `${100 + c.getBgColor() - 8}` : `48;5;${c.getBgColor()}`);
      const now = sgr.join("|");
      if (now !== was) {
        out += "\x1b[0m" + sgr.map((s) => `\x1b[${s}m`).join("");
        was = now;
      }
      out += c.getChars() || " ";
    }
    return was ? `${out}\x1b[0m` : out;
  }

  private textRow(p: Pane, y: number) {
    return p.vt.buffer.active.getLine(y)?.translateToString(true) ?? "";
  }

  /** The visible screen, row by row as drawn. */
  private visible(p: Pane, ansi: boolean): string {
    const buf = p.vt.buffer.active;
    const rows: string[] = [];
    for (let y = 0; y < p.vt.rows; y++) rows.push(ansi ? this.ansiRow(p, buf.baseY + y) : this.textRow(p, buf.baseY + y));
    while (rows.length && !rows.at(-1)) rows.pop();
    return rows.join("\n");
  }

  /** The last `lines` lines of output, wrapped rows joined back into the lines they were. */
  private recent(p: Pane, lines: number): string {
    const buf = p.vt.buffer.active;
    const out: string[] = [];
    let last = buf.baseY + p.vt.rows - 1;
    while (last >= 0 && !this.textRow(p, last)) last--;
    for (let y = last; y >= 0 && out.length < lines; y--) {
      let text = this.textRow(p, y);
      // a row that continues the one above it belongs to that line
      while (y > 0 && buf.getLine(y)?.isWrapped) {
        y--;
        text = (buf.getLine(y)?.translateToString(false) ?? "") + text;
      }
      out.unshift(text.replace(/\s+$/, ""));
    }
    return out.join("\n");
  }

  /** After everything written to the emulator so far has been parsed. */
  private settled(p: Pane): Promise<void> {
    return new Promise((res) => p.vt.write("", res));
  }

  // -------------------------------------------------------------------------------------------
  // requests

  async handle(conn: Conn, m: string, a: any): Promise<unknown> {
    switch (m) {
      case "ping":
        return { version: AFD_VERSION, pid: process.pid, dir: this.dir, home: homedir() };
      case "subscribe":
        conn.subscribed = true;
        return {};
      case "snapshot":
        return this.snapshot();
      case "workspace.create": {
        // "w_": never an id of Herdr's (both can be shown side by side: the server's dual-backend.ts)
        const id = `w_${(this.nextWorkspace++).toString(36)}`;
        const ws: Workspace = { id, label: String(a.label || "workspace"), number: this.workspaces.size + 1, nextTab: 1, nextPane: 1 };
        this.workspaces.set(id, ws);
        const made = this.newTab(ws, String(a.cwd || homedir()), "1", a.env ?? {});
        this.changed();
        return { workspaceId: id, ...made };
      }
      case "workspace.rename": {
        const ws = this.workspace(a.workspace);
        ws.label = String(a.label);
        this.changed();
        return {};
      }
      case "workspace.close": {
        const ws = this.workspace(a.workspace);
        for (const t of [...this.tabs.values()]) if (t.workspaceId === ws.id) this.removeTab(t);
        this.workspaces.delete(ws.id);
        [...this.workspaces.values()].sort((x, y) => x.number - y.number).forEach((w, i) => (w.number = i + 1));
        this.changed();
        return {};
      }
      case "tab.create": {
        const ws = this.workspace(a.workspace);
        const made = this.newTab(ws, String(a.cwd || homedir()), a.label ? String(a.label) : undefined, a.env ?? {});
        this.changed();
        return made;
      }
      case "tab.rename": {
        const t = this.tab(a.tab);
        t.label = String(a.label);
        this.changed();
        return {};
      }
      case "tab.close": {
        const t = this.tabs.get(String(a.tab));
        if (t) this.removeTab(t);
        this.changed();
        return {};
      }
      case "pane.split": {
        const base = this.pane(a.pane);
        const tab = this.tab(base.tabId);
        const ws = this.workspace(base.workspaceId);
        const id = `${ws.id}:p${(ws.nextPane++).toString(36)}`;
        const p = this.makePane(id, tab.id, ws.id, String(a.cwd || base.liveCwd || base.cwd), a.env ?? {});
        const direction: Split = a.direction === "down" ? "down" : "right";
        const ratio = Number(a.ratio) > 0.05 && Number(a.ratio) < 0.95 ? Number(a.ratio) : 0.5;
        const put = (n: LayoutNode): LayoutNode => (n.type === "pane" ? (n.paneId === base.id ? { type: "split", direction, ratio, first: n, second: { type: "pane", paneId: id } } : n) : { ...n, first: put(n.first), second: put(n.second) });
        tab.root = put(tab.root);
        this.spawnShell(p);
        this.changed();
        return { paneId: id, tabId: tab.id };
      }
      case "pane.close":
        this.removePane(this.pane(a.pane), "closed");
        return {};
      case "pane.rename": {
        this.pane(a.pane).label = a.label ? String(a.label) : undefined;
        this.changed();
        return {};
      }
      case "pane.name": {
        // the name an agent was started under in this pane ("" clears it)
        this.pane(a.pane).agentName = a.name ? String(a.name) : undefined;
        this.changed();
        return {};
      }
      case "pane.exists":
        return { exists: this.panes.has(String(a.pane)) };
      case "layout.ratio": {
        const tab = this.tab(a.tab);
        const path: boolean[] = Array.isArray(a.path) ? a.path : [];
        let n: LayoutNode = tab.root;
        for (const second of path) {
          if (n.type !== "split") throw new AfdError("bad_path", "no split there");
          n = second ? n.second : n.first;
        }
        if (n.type !== "split") throw new AfdError("bad_path", "no split there");
        n.ratio = Number(a.ratio);
        this.changed();
        return {};
      }
      case "pane.write": {
        this.write(this.pane(a.pane), a.b64 ? Buffer.from(String(a.b64), "base64") : String(a.text ?? ""));
        return {};
      }
      case "pane.paste": {
        // text as a paste: one piece for the program (its newlines are not Enter), when it asked for that
        const p = this.pane(a.pane);
        const text = String(a.text ?? "");
        this.write(p, p.vt.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text.replace(/\r?\n/g, "\r"));
        return { bracketed: p.vt.modes.bracketedPasteMode };
      }
      case "pane.keys": {
        const p = this.pane(a.pane);
        for (const k of (a.keys ?? []) as string[]) this.write(p, keyBytes(k, p.vt.modes.applicationCursorKeysMode));
        return {};
      }
      case "pane.run": {
        // a command typed into the pane's shell. A terminal takes a typed line of about 1000 bytes at most (macOS:
        // 1024), so a longer one goes through a file the shell reads in place.
        const p = this.pane(a.pane);
        let cmd = String(a.command ?? "");
        if (Buffer.byteLength(cmd) > 700 || cmd.includes("\n")) {
          const file = join(this.runDir, `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.sh`);
          writeFileSync(file, `${cmd}\n`, { mode: 0o600 });
          cmd = `. ${sq(file)}`;
          setTimeout(() => rmSync(file, { force: true }), 5 * 60_000);
        }
        this.write(p, `${cmd}\r`);
        return {};
      }
      case "pane.read": {
        const p = this.pane(a.pane);
        await this.settled(p);
        return { text: a.source === "recent" ? this.recent(p, Math.min(5000, Number(a.lines) || 80)) : this.visible(p, !!a.ansi), seq: p.seq };
      }
      case "pane.processes": {
        const p = this.pane(a.pane);
        return { shellPid: p.proc?.pid, foreground: this.foreground(p, this.procs(true)) };
      }
      case "attach":
        return this.attach(conn, a);
      case "stream.input": {
        const s = conn.streams.get(String(a.sid));
        if (!s || s.viewer.mode !== "control") return {};
        this.lead(s.pane, s.viewer);
        this.write(s.pane, String(a.text ?? ""));
        return {};
      }
      case "stream.resize": {
        const s = conn.streams.get(String(a.sid));
        if (!s) return {};
        s.viewer.cols = Number(a.cols);
        s.viewer.rows = Number(a.rows);
        if (s.viewer.mode === "control" && (s.pane.controller === s.viewer || !s.pane.controller)) {
          s.pane.controller = s.viewer;
          this.resize(s.pane, s.viewer.cols, s.viewer.rows);
        }
        return {};
      }
      case "stream.close":
        this.detach(conn, String(a.sid));
        return {};
      case "shutdown":
        setTimeout(() => this.stop(), 20);
        return {};
      default:
        throw new AfdError("unknown_method", `no method ${m}`);
    }
  }

  private workspace(id: unknown) {
    const w = this.workspaces.get(String(id));
    if (!w) throw new AfdError("workspace_not_found", `no workspace ${id}`);
    return w;
  }

  private tab(id: unknown) {
    const t = this.tabs.get(String(id));
    if (!t) throw new AfdError("tab_not_found", `no tab ${id}`);
    return t;
  }

  private newTab(ws: Workspace, cwd: string, label: string | undefined, env: Record<string, string>) {
    const n = ws.nextTab++;
    const tabId = `${ws.id}:t${n.toString(36)}`;
    const paneId = `${ws.id}:p${(ws.nextPane++).toString(36)}`;
    const number = [...this.tabs.values()].filter((t) => t.workspaceId === ws.id).length + 1;
    this.tabs.set(tabId, { id: tabId, workspaceId: ws.id, label: label ?? String(number), number, root: { type: "pane", paneId } });
    ws.activeTabId ??= tabId;
    const p = this.makePane(paneId, tabId, ws.id, cwd, env);
    this.spawnShell(p);
    return { tabId, paneId };
  }

  private async snapshot() {
    const rows = this.procs();
    const panes = [...this.panes.values()];
    // each screen as of its `seq`: what arrived is parsed before it is read
    await Promise.all(panes.map((p) => this.settled(p)));
    const fg = new Map(panes.map((p) => [p.id, this.foreground(p, rows)]));
    // where each pane is now: asked again when what runs in front changed, or its screen did
    const ask = panes.filter((p) => {
      const key = `${fg.get(p.id)?.at(-1)?.pid ?? 0}:${p.seq}`;
      if (p.cwdFor === key) return false;
      p.cwdFor = key;
      return true;
    });
    const pidOf = (p: Pane) => fg.get(p.id)?.at(-1)?.pid ?? p.proc?.pid;
    const found = this.cwds(ask.map(pidOf).filter((x): x is number => !!x));
    for (const p of ask) {
      const dir = found.get(pidOf(p) ?? 0);
      if (dir && dir !== p.liveCwd) {
        p.liveCwd = dir;
        this.save();
      }
    }
    return {
      workspaces: [...this.workspaces.values()].map((w) => ({ id: w.id, label: w.label, number: w.number, activeTabId: w.activeTabId })),
      tabs: [...this.tabs.values()].map((t) => ({ id: t.id, workspaceId: t.workspaceId, label: t.label, number: t.number, root: t.root })),
      panes: panes.map((p) => {
        const f = fg.get(p.id) ?? [];
        const busy = f.length > 0 && !this.onlyShell(f);
        return {
          id: p.id,
          tabId: p.tabId,
          workspaceId: p.workspaceId,
          label: p.label,
          agentName: p.agentName,
          title: p.title,
          cwd: p.liveCwd ?? p.cwd,
          seq: p.seq,
          inputSeq: p.inputSeq,
          shellPid: p.proc?.pid,
          foreground: f,
          cols: p.cols,
          rows: p.rows,
          alt: p.vt.buffer.active.type === "alternate",
          // what a program in front shows at the bottom of its screen (the client tells an agent's state from it)
          tail: busy ? this.visible(p, false).split("\n").slice(-40).join("\n") : undefined,
        };
      }),
    };
  }

  // -------------------------------------------------------------------------------------------
  // viewers

  /** The viewer that typed last sizes the terminal. */
  private lead(p: Pane, v: Viewer) {
    if (p.controller === v) return;
    p.controller = v;
    this.resize(p, v.cols, v.rows);
  }

  private async attach(conn: Conn, a: any) {
    const p = this.pane(a.pane);
    const sid = String(a.sid);
    this.detach(conn, sid);
    const v: Viewer = { sid, conn, mode: a.mode === "observe" ? "observe" : "control", cols: Number(a.cols) || p.cols, rows: Number(a.rows) || p.rows, pending: [] };
    p.viewers.add(v);
    conn.streams.set(sid, { pane: p, viewer: v });
    if (v.mode === "control") {
      p.controller = v;
      const resized = p.cols !== Math.floor(v.cols) || p.rows !== Math.floor(v.rows);
      this.resize(p, v.cols, v.rows);
      // a program redraws for its new size (a shell its prompt, a TUI its screen): the snapshot is taken after that,
      // so the viewer does not get the old picture and then the redraw on top of it
      if (resized) await Bun.sleep(120);
    }
    await this.settled(p);
    if (!p.viewers.has(v)) return {};
    // the screen with its history and modes, then what arrived since
    const snap = p.ser.serialize({ scrollback: SCROLLBACK });
    conn.write(JSON.stringify({ s: sid, t: "data", b: Buffer.from(snap).toString("base64"), cols: p.cols, rows: p.rows, full: true }));
    const pending = v.pending ?? [];
    v.pending = undefined;
    for (const chunk of pending) conn.write(JSON.stringify({ s: sid, t: "data", b: Buffer.from(chunk).toString("base64"), cols: p.cols, rows: p.rows }));
    return { cols: p.cols, rows: p.rows };
  }

  private detach(conn: Conn, sid: string) {
    const s = conn.streams.get(sid);
    if (!s) return;
    conn.streams.delete(sid);
    s.pane.viewers.delete(s.viewer);
    if (s.pane.controller === s.viewer) s.pane.controller = undefined;
  }

  // -------------------------------------------------------------------------------------------
  // connections

  connect(write: (line: string) => void): { conn: Conn; data: (chunk: Uint8Array) => void; close: () => void } {
    const conn: Conn = { write: (line) => write(`${line}\n`), subscribed: false, streams: new Map() };
    this.conns.add(conn);
    let buf = Buffer.alloc(0);
    const data = (chunk: Uint8Array) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      for (let i = buf.indexOf(10); i >= 0; i = buf.indexOf(10)) {
        const line = buf.subarray(0, i).toString("utf8");
        buf = buf.subarray(i + 1);
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        void this.handle(conn, String(msg.m), msg.p ?? {}).then(
          (r) => msg.id !== undefined && conn.write(JSON.stringify({ id: msg.id, r: r ?? {} })),
          (e) => msg.id !== undefined && conn.write(JSON.stringify({ id: msg.id, e: { code: e instanceof AfdError ? e.code : "internal", message: (e as Error).message } })),
        );
      }
    };
    const close = () => {
      this.conns.delete(conn);
      for (const sid of [...conn.streams.keys()]) this.detach(conn, sid);
    };
    return { conn, data, close };
  }

  /** Stop the daemon: the arrangement and the screens are saved; the shells end with it. */
  stop() {
    if (this.stopping) return;
    this.saveSnaps();
    clearTimeout(this.saveTimer);
    this.saveNow();
    this.stopping = true;
    clearInterval(this.snapTimer);
    for (const p of this.panes.values()) {
      try {
        p.pty?.close();
      } catch {}
      if (p.proc) this.killTree(p.proc.pid);
    }
    setTimeout(() => process.exit(0), 1700);
  }

  /** Files typed commands left behind by an earlier run. */
  cleanRun() {
    try {
      for (const f of readdirSync(this.runDir)) rmSync(join(this.runDir, f), { force: true });
      chmodSync(this.dir, 0o700);
    } catch {}
  }
}
