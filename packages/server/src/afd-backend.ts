// The terminal backend on afd, agent-flow's own terminal daemon (packages/afd). afd knows terminals and their
// arrangement only; what makes a pane an agent is told here, from what afd reports about it:
//   which agent   the processes in front of its terminal (each adapter knows its own: isProcess)
//   its status    the bottom of its screen and its terminal title (each adapter's `working`), a dialog on screen
//                 (menu.ts) is "blocked"; "done" once a turn has ended
// One connection per machine carries requests, the change events and every open terminal stream.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AGENT_KINDS, type AgentKind, type AgentStatus, type HLayout, type HPane, type LayoutNode, type SplitDirection } from "@af/core";
import { adapterOf, adapters } from "./agents-kit/index.ts";
import { HerdrError, type HerdrAgentInfo, type HerdrSnapshot, type SavedMachine, type StartResult, type TerminalBackend, type TerminalSink, type TerminalStream } from "./herdr.ts";
import { parseMenu, screenOverlay } from "./menu.ts";

interface AfdPane {
  id: string;
  tabId: string;
  workspaceId: string;
  label?: string;
  agentName?: string;
  title?: string;
  cwd: string;
  seq: number;
  inputSeq: number;
  shellPid?: number;
  foreground: { pid: number; argv: string[] }[];
  cols: number;
  rows: number;
  alt: boolean;
  tail?: string;
}

interface AfdSnapshot {
  workspaces: { id: string; label: string; number: number; activeTabId?: string }[];
  tabs: { id: string; workspaceId: string; label: string; number: number; root: LayoutNode }[];
  panes: AfdPane[];
}

export interface AfdOptions {
  /** Start the daemon when its socket does not answer (this machine only). */
  start?: () => Promise<void>;
  /** Where the SSH machines the user added are kept (the local backend only). */
  machinesFile?: string;
  /** A working agent counts as finished after its screen has shown it idle this long (its spinner can blink). */
  settleMs?: number;
  /** How long a started agent may take to show its input box. */
  startTimeoutMs?: number;
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const SHELL_NAME = /^-?(zsh|bash|sh|dash|fish|ksh|tcsh|csh|nu|login)$/;

/** Which agent a pane's foreground processes are, if any agent-flow drives. */
export function agentOf(foreground: { argv: string[] }[]): AgentKind | undefined {
  for (const a of adapters()) if (foreground.some((f) => a.isProcess(f.argv))) return a.kind;
  return undefined;
}

/** What an agent's screen says it does now: working, blocked on a dialog, or idle at its input box. */
export function screenStatus(kind: string, tail: string, title: string | undefined): "working" | "blocked" | "idle" {
  const a = adapterOf(kind);
  if (a?.working?.(tail.split("\n"), title)) return "working";
  if (parseMenu(tail, kind) || screenOverlay(tail, kind)?.hint) return "blocked";
  return "idle";
}

export class Afd implements TerminalBackend {
  private sock?: Awaited<ReturnType<typeof Bun.connect>>;
  private connecting?: Promise<void>;
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private nextSid = 1;
  private waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private streams = new Map<string, TerminalSink>();
  private watchers = new Set<() => void>();
  private last?: AfdSnapshot;
  /** Per pane: the status told last, from which screen, and since when its screen shows it idle. */
  private status = new Map<string, { seq: number; title?: string; kind: string; status: AgentStatus; idleSince?: number; firstInput: number }>();
  private watchTimer?: ReturnType<typeof setInterval>;
  /** What an agent's own hook said last (hooks.ts), per pane: it holds for a moment, then the screen is read again. */
  private hooks = new Map<string, { kind: string; state: "working" | "done" | "blocked"; at: number; seq?: number }>();

  reportAgentState(paneId: string, kind: string, state: "working" | "done" | "blocked") {
    this.hooks.set(paneId, { kind, state, at: Date.now() });
  }

  constructor(
    readonly socket: string,
    private opts: AfdOptions = {},
  ) {}

  // -------------------------------------------------------------------------------------------
  // the connection

  private async connect(): Promise<void> {
    if (this.sock) return;
    this.connecting ??= (async () => {
      const open = () =>
        Bun.connect({
          unix: this.socket,
          socket: {
            data: (_s, d) => this.onData(d),
            close: () => this.onClose(),
            error: () => this.onClose(),
          },
        });
      try {
        this.sock = await open();
      } catch (e) {
        if (!this.opts.start) throw new HerdrError("socket", `cannot reach afd at ${this.socket}: ${(e as Error).message}`);
        await this.opts.start();
        let err: unknown;
        for (let i = 0; i < 50 && !this.sock; i++) {
          try {
            this.sock = await open();
          } catch (x) {
            err = x;
            await Bun.sleep(100);
          }
        }
        if (!this.sock) throw new HerdrError("socket", `afd did not start (${this.socket}): ${(err as Error)?.message ?? "no answer"}`);
      }
      if (this.watchers.size) void this.call("subscribe").catch(() => {});
    })().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  private onClose() {
    if (!this.sock) return;
    this.sock = undefined;
    this.buf = Buffer.alloc(0);
    for (const w of this.waiting.values()) {
      clearTimeout(w.timer);
      w.rej(new HerdrError("socket", "the connection to afd closed"));
    }
    this.waiting.clear();
    const sinks = [...this.streams.values()];
    this.streams.clear();
    for (const s of sinks) s.closed("the connection to the terminal daemon closed", true);
  }

  private onData(d: Uint8Array) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : Buffer.from(d);
    for (let i = this.buf.indexOf(10); i >= 0; i = this.buf.indexOf(10)) {
      const line = this.buf.subarray(0, i).toString("utf8");
      this.buf = this.buf.subarray(i + 1);
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.id !== undefined) {
        const w = this.waiting.get(m.id);
        if (!w) continue;
        this.waiting.delete(m.id);
        clearTimeout(w.timer);
        if (m.e) w.rej(new HerdrError(m.e.code ?? "error", m.e.message ?? "afd failed"));
        else w.res(m.r);
      } else if (m.s !== undefined) {
        const sink = this.streams.get(m.s);
        if (!sink) continue;
        if (m.t === "data") sink.frame({ bytes: m.b, width: m.cols, height: m.rows, full: !!m.full, raw: true });
        else {
          this.streams.delete(m.s);
          sink.closed(m.reason);
        }
      } else if (m.ev === "changed") for (const w of this.watchers) w();
    }
  }

  private async call(method: string, params: object = {}, timeoutMs = 10_000): Promise<any> {
    await this.connect();
    return new Promise((res, rej) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        rej(new HerdrError("timeout", `afd ${method} timed out`));
      }, timeoutMs);
      this.waiting.set(id, { res, rej, timer });
      this.sock!.write(JSON.stringify({ id, m: method, p: params }) + "\n");
    });
  }

  /** The daemon's version, pid and the machine's home folder. */
  info(): Promise<{ version: number; pid: number; dir: string; home: string }> {
    return this.call("ping");
  }

  /** Stop the daemon (its shells end with it; the arrangement is kept for its next start). */
  async shutdown() {
    await this.call("shutdown").catch(() => {});
  }

  close() {
    clearInterval(this.watchTimer);
    const s = this.sock;
    this.onClose();
    s?.end();
  }

  // -------------------------------------------------------------------------------------------
  // the model

  private async raw(): Promise<AfdSnapshot> {
    this.last = (await this.call("snapshot")) as AfdSnapshot;
    return this.last;
  }

  private statusOf(p: AfdPane, kind: AgentKind | undefined, now: number): AgentStatus {
    if (!kind) {
      this.status.delete(p.id);
      return "unknown";
    }
    const was = this.status.get(p.id);
    if (was && was.kind !== kind) this.status.delete(p.id);
    const prev = was?.kind === kind ? was : undefined;
    // its own hook: taken as it is while it is fresh. A turn that began: until its screen shows it (5 s at most).
    // A turn that ended: at once, past the last frames of its spinner. A permission it needs: while its screen stays
    // as it is (answering it draws something).
    const h = this.hooks.get(p.id);
    if (h && h.kind === kind) {
      h.seq ??= p.seq;
      const age = now - h.at;
      // (a permission is asked in place of its input box: with the box on screen, nothing is asked any more)
      const boxShown = () => adapterOf(kind)?.inputText((p.tail ?? "").split("\n")) !== undefined;
      const holds = h.state === "working" ? age < 5000 : h.state === "done" ? age < 1500 : p.seq === h.seq && (age < 1500 || !boxShown());
      if (holds) {
        this.status.set(p.id, { seq: -1, title: p.title, kind, status: h.state, firstInput: prev?.firstInput ?? p.inputSeq });
        return h.state;
      }
      this.hooks.delete(p.id);
    } else if (h) this.hooks.delete(p.id);
    // the same screen and title as last time, and nothing waiting to be confirmed: the same answer
    if (prev && prev.seq === p.seq && prev.title === p.title && prev.idleSince === undefined) return prev.status;
    const seen = screenStatus(kind, p.tail ?? "", p.title);
    let status: AgentStatus;
    let idleSince: number | undefined;
    if (seen === "working" || seen === "blocked") status = seen;
    else if (prev?.status === "working") {
      // idle on screen after working: finished once it has stayed so (a spinner between two frames is not the end)
      idleSince = prev.idleSince ?? now;
      // "done" is the end of a turn: something was typed into it since it started (what it draws while starting can
      // look like work)
      const turn = p.inputSeq > (prev.firstInput ?? p.inputSeq);
      status = now - idleSince >= (this.opts.settleMs ?? 600) ? (turn ? "done" : "idle") : "working";
      if (status !== "working") idleSince = undefined;
    } else status = prev?.status === "done" ? "done" : "idle";
    this.status.set(p.id, { seq: p.seq, title: p.title, kind, status, idleSince, firstInput: prev?.firstInput ?? p.inputSeq });
    return status;
  }

  async snapshot(): Promise<HerdrSnapshot> {
    const s = await this.raw();
    const now = Date.now();
    for (const id of this.status.keys()) if (!s.panes.some((p) => p.id === id)) this.status.delete(id);
    const panes: HPane[] = s.panes.map((p) => {
      const agent = agentOf(p.foreground);
      return {
        machine: "local",
        id: p.id,
        tabId: p.tabId,
        workspaceId: p.workspaceId,
        agent,
        agentName: agent ? p.agentName : undefined,
        agentStatus: this.statusOf(p, agent, now),
        label: p.label,
        title: p.title?.replace(/^[⠀-⣿◐-◓✳✶✻✽·*]\s+/, "") || undefined,
        cwd: p.cwd,
      };
    });
    const rank = (st: string) => ["blocked", "working", "done", "idle"].indexOf(st);
    return {
      workspaces: s.workspaces.map((w) => {
        const mine = panes.filter((p) => p.workspaceId === w.id && p.agent).map((p) => p.agentStatus);
        const top = mine.filter((x) => rank(x) >= 0).sort((a, b) => rank(a) - rank(b))[0];
        return { machine: "local", id: w.id, label: w.label, number: w.number, activeTabId: w.activeTabId, agentStatus: top ?? "unknown" };
      }),
      tabs: s.tabs.map((t) => ({ id: t.id, workspaceId: t.workspaceId, label: t.label, number: t.number })),
      panes,
      layoutSigs: Object.fromEntries(s.tabs.map((t) => [t.id, JSON.stringify(t.root)])),
    };
  }

  async exportLayout(tabId: string): Promise<HLayout> {
    const t = this.last?.tabs.find((x) => x.id === tabId) ?? (await this.raw()).tabs.find((x) => x.id === tabId);
    if (!t) throw new HerdrError("tab_not_found", `no tab ${tabId}`);
    return { tabId, root: t.root, zoomed: false };
  }

  watchLifecycle(onEvent: () => void) {
    this.watchers.add(onEvent);
    void this.call("subscribe").catch(() => {});
    // after a daemon restart: connect and subscribe again
    this.watchTimer ??= setInterval(() => {
      if (!this.sock && this.watchers.size) void this.connect().catch(() => {});
    }, 2000);
    return () => void this.watchers.delete(onEvent);
  }

  private async paneOf(target: string): Promise<string> {
    const find = (s?: AfdSnapshot) => s?.panes.find((p) => p.id === target || p.agentName === target)?.id;
    const id = find(this.last) ?? find(await this.raw());
    if (!id) throw new HerdrError("agent_not_found", `no pane or agent ${target}`);
    return id;
  }

  // -------------------------------------------------------------------------------------------
  // arrangement

  createWorkspace(label: string, cwd: string, env: Record<string, string> = {}) {
    return this.call("workspace.create", { label, cwd, env });
  }

  createTab(workspaceId: string, cwd: string, label: string, env: Record<string, string>) {
    return this.call("tab.create", { workspace: workspaceId, cwd, label, env });
  }

  async renameTab(tabId: string, label: string) {
    await this.call("tab.rename", { tab: tabId, label }).catch(() => {});
  }

  async closeTab(tabId: string) {
    await this.call("tab.close", { tab: tabId }).catch(() => {});
  }

  async closeWorkspace(workspaceId: string) {
    await this.call("workspace.close", { workspace: workspaceId });
  }

  async renameWorkspace(workspaceId: string, label: string) {
    await this.call("workspace.rename", { workspace: workspaceId, label });
  }

  splitPane(paneId: string, direction: SplitDirection, cwd: string | undefined, env: Record<string, string>, ratio?: number) {
    return this.call("pane.split", { pane: paneId, direction, cwd, env, ratio });
  }

  async closePane(paneId: string) {
    await this.call("pane.close", { pane: paneId });
  }

  async setSplitRatio(tabId: string, path: boolean[], ratio: number) {
    await this.call("layout.ratio", { tab: tabId, path, ratio });
  }

  async renamePane(paneId: string, label: string) {
    await this.call("pane.rename", { pane: paneId, label }).catch(() => {});
  }

  async paneExists(paneId: string) {
    return this.call("pane.exists", { pane: paneId }).then(
      (r) => !!r.exists,
      () => false,
    );
  }

  // -------------------------------------------------------------------------------------------
  // agents

  /**
   * Start an agent in a pane's shell under `name`, and wait until its input box is up. Not ok with code
   * "agent_not_ready" when it shows something else first (a folder-trust question, a login): the user answers that.
   * "pane_busy" while the shell is not at its prompt yet (a pane made a moment ago), or something runs in it.
   */
  async startAgent(name: string, kind: AgentKind, paneId: string, args: string[]): Promise<StartResult> {
    try {
      const procs = await this.call("pane.processes", { pane: paneId });
      const fg = (procs.foreground ?? []) as { argv: string[] }[];
      if (!fg.length) return { ok: false, code: "pane_busy", message: "its shell is not ready yet" };
      if (agentOf(fg)) return { ok: false, code: "agent_running", message: `an agent already runs in ${paneId}` };
      if (fg.some((f) => !SHELL_NAME.test((f.argv[0] ?? "").split("/").at(-1)!))) return { ok: false, code: "pane_busy", message: `${fg.at(-1)?.argv[0] ?? "something"} runs in ${paneId}` };
      await this.call("pane.name", { pane: paneId, name });
      await this.call("pane.run", { pane: paneId, command: [adapterOf(kind)?.bin ?? kind, ...args].map(sq).join(" ") });
      const end = Date.now() + (this.opts.startTimeoutMs ?? 60_000);
      let seen = false;
      for (await Bun.sleep(300); Date.now() < end; await Bun.sleep(250)) {
        const p = (await this.raw()).panes.find((x) => x.id === paneId);
        if (!p) return { ok: false, code: "pane_closed", message: `${paneId} closed while ${kind} was starting` };
        if (agentOf(p.foreground) !== kind) {
          // not there (yet), or it ended at once: the shell is back at its prompt
          if (seen || Date.now() > end - (this.opts.startTimeoutMs ?? 60_000) + 15_000) return { ok: false, code: "agent_exited", message: `${kind} did not stay running: ${(await this.readPane(paneId, 6)).trim().split("\n").slice(-3).join(" / ")}` };
          continue;
        }
        seen = true;
        const screen = await this.readScreen(paneId, true);
        if (adapterOf(kind)?.inputText(screen.split("\n")) !== undefined) return { ok: true };
        if (parseMenu(screen, kind) || screenOverlay(screen, kind)?.hint) return { ok: false, code: "agent_not_ready", message: `${kind} asks something before it starts` };
      }
      return { ok: false, code: "agent_not_ready", message: `${kind} did not show its input box in time` };
    } catch (e) {
      if (e instanceof HerdrError) return { ok: false, code: e.code, message: e.message };
      throw e;
    }
  }

  async listAgents(): Promise<HerdrAgentInfo[]> {
    const s = await this.snapshot();
    return s.panes.filter((p) => p.agent).map((p) => ({ name: p.agentName, paneId: p.id, tabId: p.tabId, status: p.agentStatus as AgentStatus }));
  }

  /** Type `text` into the agent as one paste, then Enter. */
  async prompt(target: string, text: string) {
    const pane = await this.paneOf(target);
    await this.call("pane.paste", { pane, text });
    // the program takes the paste in before the key that sends it (longer for a long text)
    await Bun.sleep(Math.min(600, 80 + Math.floor(text.length / 50)));
    await this.call("pane.keys", { pane, keys: ["enter"] });
  }

  async sendKeys(target: string, keys: string[]) {
    await this.call("pane.keys", { pane: await this.paneOf(target), keys });
  }

  async sendText(paneId: string, text: string) {
    await this.call("pane.write", { pane: paneId, text });
  }

  /**
   * Type a command into the pane's shell. Only when a shell is what runs in front: typed into a program, the line's
   * Enter would answer whatever that program shows (a folder-trust question takes it for "yes"). A pane made a
   * moment ago is waited for (its shell runs its profile first).
   */
  async runInPane(paneId: string, command: string) {
    let front = "";
    for (const end = Date.now() + 5000; ; await Bun.sleep(150)) {
      const fg = await this.processes(paneId);
      const other = fg.find((f) => !SHELL_NAME.test((f.argv[0] ?? "").split("/").at(-1)!));
      if (fg.length && !other) break;
      front = other?.argv[0] ?? "its shell is not ready";
      if (Date.now() > end) throw new HerdrError("pane_busy", `not typed into ${paneId}: ${front} runs there, not a shell at its prompt`);
    }
    await this.call("pane.run", { pane: paneId, command });
  }

  async readPane(paneId: string, lines: number) {
    return String((await this.call("pane.read", { pane: paneId, source: "recent", lines })).text ?? "");
  }

  async readScreen(paneId: string, ansi = false) {
    return String((await this.call("pane.read", { pane: paneId, source: "visible", ansi })).text ?? "");
  }

  async processes(paneId: string): Promise<{ pid: number; argv: string[] }[]> {
    const r = await this.call("pane.processes", { pane: paneId }).catch(() => undefined);
    return r?.foreground ?? [];
  }

  async processArgv(paneId: string) {
    return (await this.processes(paneId)).map((p) => p.argv);
  }

  async shellPid(paneId: string): Promise<number | undefined> {
    const r = await this.call("pane.processes", { pane: paneId }).catch(() => undefined);
    return r?.shellPid;
  }

  // -------------------------------------------------------------------------------------------
  // terminals

  openTerminal(paneId: string, mode: "control" | "observe", cols: number, rows: number, sink: TerminalSink): TerminalStream {
    const sid = `s${this.nextSid++}`;
    let open = true;
    this.streams.set(sid, {
      frame: (f) => open && sink.frame(f),
      closed: (reason, error) => {
        if (!open) return;
        open = false;
        sink.closed(reason, error);
      },
    });
    const send = (m: string, p: object) => void this.call(m, { sid, ...p }).catch(() => {});
    this.call("attach", { sid, pane: paneId, mode, cols, rows }).catch((e) => {
      if (!open) return;
      open = false;
      this.streams.delete(sid);
      sink.closed((e as Error).message, true);
    });
    return {
      input: (text) => open && send("stream.input", { text }),
      resize: (c, r) => open && send("stream.resize", { cols: c, rows: r }),
      // the viewer has the pane's history itself (raw output after a snapshot): nothing to scroll here
      scroll: () => {},
      close: () => {
        if (!open) return;
        open = false;
        this.streams.delete(sid);
        send("stream.close", {});
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // SSH machines the user added (kept by agent-flow; afd is deployed to them on connect)

  private readMachines(): SavedMachine[] {
    const f = this.opts.machinesFile;
    if (!f || !existsSync(f)) return [];
    try {
      return JSON.parse(readFileSync(f, "utf8")) as SavedMachine[];
    } catch {
      return [];
    }
  }

  private writeMachines(list: SavedMachine[]) {
    const f = this.opts.machinesFile;
    if (!f) throw new HerdrError("unsupported", "machines are kept by the local backend");
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(list, null, 2));
  }

  async savedMachines() {
    return this.readMachines();
  }

  async addMachine(target: string, label?: string, session?: string) {
    const list = this.readMachines();
    const name = (label || target).trim();
    if (list.some((m) => m.target === target)) throw new HerdrError("machine_add_failed", `${target} is in the list already`);
    // it must answer without a prompt: agent-flow has no terminal to ask in
    const p = Bun.spawnSync(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", target, "true"], { stdout: "ignore", stderr: "pipe" });
    if (p.exitCode !== 0) throw new HerdrError("machine_add_failed", p.stderr.toString().trim().split("\n").at(-1) || `ssh ${target} failed`);
    const id = `m${Date.now().toString(36)}`;
    this.writeMachines([...list, { id, label: name, target, session: session || "default" }]);
  }

  async removeMachine(profileId: string) {
    this.writeMachines(this.readMachines().filter((m) => m.id !== profileId));
  }
}

/** Whether a pane id is one of afd's or Herdr's ("w3:p4"): both name panes the same way. */
export const isPaneId = (id: string) => /^w[\w-]*:p[\w-]+$/.test(id);
export const DRIVEN_KINDS: readonly string[] = AGENT_KINDS;
