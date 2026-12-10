// The live Herdr model of every machine (local, and remote machines over SSH), and viewer panes.
//
// Herdr owns the layout. This module mirrors it for the UI and `af ls`, and turns user/agent requests
// (split, close, show a file, read a pane, prompt an agent) into Herdr calls on the right machine.
// Ids from remote machines carry the machine key as a prefix ("ds03~w3:p4"); local ids have none.
// A viewer pane is an ordinary local Herdr pane that runs `af viewer`; the registry here tells the web UI
// to draw a rich file/web view for it instead.

import type { TerminalSink, TerminalStream } from "./herdr.ts";
import { adapterFor, adapterOf } from "./agents-kit/index.ts";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { AGENT_KINDS, type AgentKind, type ChatSource, type HLayout, type HMachine, type HPane, type HTab, type HWorkspace, type HerdrModel, type LayoutNode, type QueuedMessage, type ShowRequest, type SplitDirection, type ViewRec, MACHINE_SEP, splitId } from "@af/core";
import type { TerminalBackend } from "./herdr.ts";
import { AfError } from "./errors.ts";
import { composePrompt, saveLocal, stamp } from "./attachments.ts";
import { type RemoteMachine, machineKey, sq } from "./remote.ts";
import { type Menu, type Overlay, keysToChoose, parseMenu, screenOverlay } from "./menu.ts";
import { clearBoxKeys, controlSteps, inputText } from "./controls.ts";
import { claudeSession, parseRemoteCounts, remoteCheckScript, runningTasks, taskDir } from "./background.ts";
import type { SleepRecord } from "./sleep.ts";
import { dropMissingFiles, keptOptions, resumeArgs, sessionOf } from "./agent-session.ts";
import { type Exec, remoteStat } from "./remote-files.ts";

/** What Workspaces needs from a remote connection (RemoteMachine, or a fake in tests). */
export type RemoteLike = Pick<RemoteMachine, "state" | "error" | "home" | "connect" | "close" | "exec"> & Partial<Pick<RemoteMachine, "verify" | "masterAlive" | "forwardRemoteSocket">>;

export interface WorkspacesOptions {
  home: string;
  backend: TerminalBackend;
  /** Env for panes agent-flow creates on this machine, so `af` works inside them. */
  paneEnv: () => Record<string, string>;
  /** Builds the connection and Herdr backend for a saved remote machine. */
  remote?: (spec: { key: string; label: string; target: string; session: string; backend?: "afd" | "herdr" }, onChange: () => void) => { remote: RemoteLike; backend: () => TerminalBackend };
  /** How often Herdr's saved machine list is re-read (it can change in the Herdr TUI too). */
  machinesPollMs?: number;
  /** Tell the user about connection trouble. */
  notify?: (level: "error" | "warn" | "info", source: string, text: string, detail?: string) => void;
  now?: () => string;
  /** How background work is found (see background.ts); tests replace it. */
  background?: { session: (pid: number) => string | undefined; dir: (session: string) => string | undefined; count: (dirs: string[]) => Promise<Map<string, number>> };
  /** Screen checks (150 ms apart) for a steered message to show up as waiting (tests make it short). */
  steerPolls?: number;
  /** How long a gemini prompt is watched for staying unsent in its box (tests make it short). */
  submitCheckMs?: number;
  /** How long after a key pressed in a pane's web terminal agent-flow does not type into it (default 4 s). */
  typingQuietMs?: number;
  /** How often remote machines are polled (local: every refresh). */
  remotePollMs?: number;
}

interface Machine {
  meta: HMachine;
  /** Herdr's profile id, for remote machines. */
  profileId?: string;
  backend?: TerminalBackend;
  remote?: RemoteLike;
  makeBackend?: () => TerminalBackend;
  workspaces: HWorkspace[];
  tabs: HTab[];
  panes: HPane[];
  layouts: Record<string, HLayout>;
  sigs: Record<string, string>;
  stopWatch?: () => void;
  lastPoll: number;
  /** Consecutive failed snapshots; two in a row make the connection check itself. */
  failedPolls: number;
  /** The connection failed or dropped since it was last fine (so "connected again" is worth saying). */
  troubled?: boolean;
  /** Each pane's agent status and when it changed to it (undefined: it had it when we first looked). */
  since?: Map<string, { status: string; at?: string }>;
  /** Background tasks each claude pane still waits on (see background.ts), and when each was last checked. */
  background?: Map<string, { n: number; at: number; for?: string }>;
  /** Remote machines: panes whose check is on its way over SSH (their turn end waits for it), and whether one runs. */
  bgPending?: Set<string>;
  bgRunning?: boolean;
  /** When each pane last became active (working, or waiting on background work), for turn ends. */
  activeSince?: Map<string, number>;
  /** Panes showing a question Herdr does not report (see checkAsking), and when they were last checked. */
  asking?: Map<string, string>;
  /** Panes that showed a notice (not a question) on the last check: a notice seen twice in a row counts as asking. */
  overlaySeen?: Set<string>;
  askingAt?: number;
  askingBusy?: boolean;
}

/** A running agent remembered for after a Herdr restart (see Workspaces.known). */
export type KnownAgent = SleepRecord & { shellPid: number; agentPid: number; paneCwd: string; at: string };

/** The agent that last ran in a pane, and the conversation it had there (the chat view keeps showing it). */
export interface LastAgent {
  agent: string;
  path?: string;
  sessionId?: string;
  exit?: Pick<HPane, "cwd" | "title" | "session">;
  /** Its Herdr agent name and what it was started with: a message to the exited pane starts it again on these. */
  name?: string;
  args?: string[];
  cwd?: string;
  at: string;
}

const sameDir = (a: string, b: string) => {
  const t = (x: string) => x.replace(/\/+$/, "").replace(/^\/private\//, "/");
  return t(a) === t(b) || t(a).startsWith(`${t(b)}/`) || t(b).startsWith(`${t(a)}/`);
};

const isUrl = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);

/**
 * A workspace's status from its agents, most urgent first: asking (a question on screen, also one Herdr misses) >
 * working > done > idle. Herdr's own workspace status ranks "done" (finished, not looked at yet) above "working", so
 * a workspace with one finished agent showed "done" while another agent in it was still working.
 */
const BACKGROUND = { session: (pid: number) => claudeSession(pid), dir: (sid: string) => taskDir(sid), count: runningTasks };

/** done/idle while background work runs is "background" (still at work, not finished). */
export const effectiveStatus = (status: string, background: number) => ((status === "done" || status === "idle") && background > 0 ? "background" : status);
const STATUS_RANK = ["blocked", "working", "background", "done", "idle", "unknown"];

/**
 * Agents whose own Enter, typed while they work, joins the running turn: codex shows "Messages to be submitted
 * after next tool call" and sends it there. Others hold typed text until their turn ends (claude, gemini), so a
 * message sent to them while working waits in agent-flow's queue.
 */
const JOINS_TURN: Record<string, true> = { codex: true };
export function workspaceStatus(panes: HPane[], herdrStatus: string) {
  const statuses = panes.filter((p) => p.agent).map((p) => (p.asking ? "blocked" : effectiveStatus(p.agentStatus, p.background ?? 0) === "background" ? "working" : p.agentStatus));
  if (!statuses.length) return herdrStatus;
  const rank = (st: string) => {
    const i = STATUS_RANK.indexOf(st);
    return i < 0 ? STATUS_RANK.length : i;
  };
  return statuses.sort((a, b) => rank(a) - rank(b))[0]!;
}

export class Workspaces {
  model: HerdrModel = { machines: [], workspaces: [], tabs: [], panes: [], layouts: {} };
  views: Record<string, ViewRec> = {};
  /** Messages waiting for their agent's turn to end, by pane. Saved, so they survive a restart. */
  queue: Record<string, QueuedMessage[]> = {};
  private queueFile: string;
  /** Each machine's agent statuses and when they changed (pane ids as Herdr knows them), saved across restarts. */
  private statusFile: string;
  private savedStatus: Record<string, Record<string, { status: string; at?: string }>> = {};
  private statusSave?: ReturnType<typeof setTimeout>;
  /** When a queued message was last delivered to a pane (the next waits until the agent has taken it up). */
  private queueSentAt = new Map<string, number>();
  private draining = new Set<string>();
  /** When agent-flow last typed a prompt into each pane. Herdr takes a few seconds to see the agent start. */
  private promptedAt = new Map<string, number>();
  /** When the user last pressed a key in each pane's web terminal. */
  private typedAt = new Map<string, number>();
  /** Panes agent-flow types nothing into for now (its agent is being replaced: handoff.ts). */
  private held = new Set<string>();
  /** Sessions by pane: given at launch (claude --session-id) or reported by claude's SessionStart hook. */
  sessions: Record<string, { id: string; path?: string; agent?: AgentKind }> = {};
  /**
   * Agents stopped for being idle (sleep.ts), by pane: their pane stays and shows them as they were; a prompt starts
   * them again on their conversation (wake). Saved across restarts.
   */
  private asleep: Record<string, SleepRecord & { stopping?: boolean }> = {};
  private asleepFile: string;
  /**
   * How to start each running agent again, kept up to date (sleep.ts remembers them), with the pane's shell then.
   * After the Herdr server restarts (a reboot), Herdr makes the panes again from its saved layout with new shells and
   * no agents: a pane whose shell is new and whose agent is gone becomes a stopped agent (asleep), so its page stays
   * and a message resumes it. The same shell with no agent: the user exited it; forgotten. Saved across restarts.
   */
  private known: Record<string, KnownAgent> = {};
  private knownFile: string;
  /**
   * The agent that last ran in a pane and the conversation it had: after its process exits (Herdr then reports no
   * agent there, and a terminal that drew in the alternate screen is empty), the chat view still shows that
   * conversation. Forgotten when another agent starts in the pane, or the pane is gone. Saved across restarts.
   */
  private last: Record<string, LastAgent> = {};
  private lastFile: string;
  private restoreChecked = new Map<string, number>();
  private restoring = false;
  private sleepOps = new Map<string, Promise<void>>();
  private wakeOps = new Map<string, Promise<void>>();
  private machines = new Map<string, Machine>();
  private listeners = new Set<() => void>();
  private refreshing?: Promise<void>;
  /** A refresh asked for while one is running: it starts after it (callers get a pass that saw their change). */
  private queued?: Promise<void>;
  /** Per machine: its refresh in flight, so the timer and an operation that changed it do not do it twice at once. */
  private refreshingOne = new Map<string, Promise<void>>();
  /** Machines a refresh was asked for while one was running: its snapshot predates the change, so one more follows. */
  private refreshAgain = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private debounce?: ReturnType<typeof setTimeout>;
  private lastJson = "";
  private viewsFile: string;
  private now: () => string;
  /** Herdr profile ids of machines the user connected: reconnected on every start until they disconnect. */
  private autoconnect = new Set<string>();
  private autoFile: string;
  /**
   * Each saved machine's Herdr, as "<machine id>|<home>" (learned when it connects; saved). Two saved machines with the
   * same are two routes (SSH targets) to one Herdr: its panes are shown, and used, under the first of them in the list.
   */
  private identities: Record<string, string> = {};
  private identityFile: string;
  private remapListeners = new Set<(from: string, to: string) => void>();

  constructor(private opts: WorkspacesOptions) {
    this.viewsFile = join(opts.home, "views.json");
    this.statusFile = join(opts.home, "status.json");
    try {
      if (existsSync(this.statusFile)) this.savedStatus = JSON.parse(readFileSync(this.statusFile, "utf8"));
    } catch {}
    this.knownFile = join(opts.home, "known-agents.json");
    try {
      if (existsSync(this.knownFile)) this.known = JSON.parse(readFileSync(this.knownFile, "utf8"));
    } catch {}
    this.lastFile = join(opts.home, "last-agents.json");
    try {
      if (existsSync(this.lastFile)) this.last = JSON.parse(readFileSync(this.lastFile, "utf8"));
    } catch {}
    this.asleepFile = join(opts.home, "asleep.json");
    try {
      if (existsSync(this.asleepFile)) this.asleep = JSON.parse(readFileSync(this.asleepFile, "utf8"));
    } catch {}
    for (const r of Object.values(this.asleep)) delete r.stopping; // a stop cut short by a restart: checked at the next look
    this.queueFile = join(opts.home, "queue.json");
    try {
      if (existsSync(this.queueFile)) this.queue = JSON.parse(readFileSync(this.queueFile, "utf8"));
    } catch {}
    this.now = opts.now ?? (() => new Date().toISOString());
    if (existsSync(this.viewsFile)) this.views = JSON.parse(readFileSync(this.viewsFile, "utf8"));
    this.autoFile = join(opts.home, "machines.json");
    if (existsSync(this.autoFile)) for (const id of (JSON.parse(readFileSync(this.autoFile, "utf8")).connected ?? []) as string[]) this.autoconnect.add(id);
    const sf = join(opts.home, "sessions.json");
    if (existsSync(sf))
      for (const [k, v] of Object.entries(JSON.parse(readFileSync(sf, "utf8")) as Record<string, unknown>))
        this.sessions[k] = typeof v === "string" ? { id: v } : (v as (typeof this.sessions)[string]);
    this.identityFile = join(opts.home, "machine-ids.json");
    try {
      if (existsSync(this.identityFile)) this.identities = JSON.parse(readFileSync(this.identityFile, "utf8"));
    } catch {}
    this.machines.set("local", this.newMachine({ id: "local", label: "Local", target: "local", local: true, state: "online" }, opts.backend));
  }

  // -------------------------------------------------------------------------------------------
  // routes: saved machines that reach the same Herdr

  /** The machine whose ids stand for this machine's Herdr: the first in the list with the same Herdr, else itself. */
  primaryOf(machine: string): string {
    const me = this.identities[machine];
    if (!me || machine === "local") return machine;
    for (const [k, m] of this.machines) if (!m.meta.local && this.identities[k] === me) return k;
    return machine;
  }

  /** The other routes to the Herdr of `primary`. */
  private aliasesOf(primary: string): Machine[] {
    const me = this.identities[primary];
    if (!me) return [];
    return [...this.machines.values()].filter((m) => !m.meta.local && m.meta.id !== primary && this.identities[m.meta.id] === me);
  }

  /** An id as agent-flow keeps it: one on another route to a machine's Herdr goes under that machine. */
  canonId(id: string) {
    const { machine, raw } = splitId(id);
    const p = this.primaryOf(machine);
    return p === machine ? id : `${p}${MACHINE_SEP}${raw}`;
  }

  /** The connection a machine's ids go through: its own, or (while that is down) another route to its Herdr. */
  private io(m: Machine): { backend?: TerminalBackend; remote?: RemoteLike; via?: Machine } {
    if (m.backend || m.meta.local) return { backend: m.backend, remote: m.remote };
    for (const a of this.aliasesOf(m.meta.id)) if (a.backend) return { backend: a.backend, remote: a.remote, via: a };
    return { backend: m.backend, remote: m.remote };
  }

  /** Called when the ids of machine `from` become those of machine `to` (another route to the same Herdr). */
  onRemap(fn: (from: string, to: string) => void) {
    this.remapListeners.add(fn);
    return () => this.remapListeners.delete(fn);
  }

  /** Which Herdr a remote machine reaches: learned once it is connected; routes are regrouped when it is new. */
  private async learnIdentity(m: Machine) {
    const r = m.remote;
    if (!r || m.meta.local) return;
    // machine-id (Linux) or the hardware UUID (macOS), else the host name and the Herdr socket's inode; and the home
    // folder (each user has a Herdr of their own)
    const cmd = `id=$(cat /etc/machine-id 2>/dev/null || cat /var/lib/dbus/machine-id 2>/dev/null || ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null | awk -F'"' '/IOPlatformUUID/{print $4}'); [ -n "$id" ] || id="$(hostname):$(ls -i "$HOME/.config/herdr/herdr.sock" 2>/dev/null | awk '{print $1}')"; printf '%s|%s' "$id" "$HOME"`;
    const out = await r.exec(cmd, { timeoutMs: 15_000 }).catch(() => undefined);
    const id = out && out.code === 0 ? out.out.toString().trim() : "";
    if (!/^[^|]+\|\/./.test(id) || this.identities[m.meta.id] === id) return;
    const before = new Map([...this.machines.keys()].map((k) => [k, this.primaryOf(k)]));
    this.identities[m.meta.id] = id;
    writeFileSync(this.identityFile, JSON.stringify(this.identities, null, 2));
    this.regroup(before);
  }

  /** After routes changed: a machine that stood for a Herdr and now is another route to it hands its ids over. */
  private regroup(before: Map<string, string>) {
    for (const [k, was] of before) {
      const now = this.machines.has(k) ? this.primaryOf(k) : before.get(k)!;
      if (was === k && now !== k) this.remap(k, now);
    }
    for (const m of this.machines.values()) m.lastPoll = 0;
    this.publish(true);
    void this.refresh();
  }

  /** Move everything kept under machine `from`'s ids to machine `to`'s (the same Herdr, so the same raw ids). */
  private remap(from: string, to: string) {
    const pre = `${from}${MACHINE_SEP}`;
    const move = (id: string) => (id.startsWith(pre) ? `${to}${MACHINE_SEP}${id.slice(pre.length)}` : id);
    const rekey = <T>(rec: Record<string, T>, fix?: (v: T, key: string) => T, keep?: (a: T, b: T) => T) => {
      for (const k of Object.keys(rec)) {
        if (!k.startsWith(pre)) continue;
        const nk = move(k);
        const v = fix ? fix(rec[k]!, nk) : rec[k]!;
        rec[nk] = nk in rec && keep ? keep(rec[nk]!, v) : nk in rec ? rec[nk]! : v;
        delete rec[k];
      }
    };
    // a stopped agent recorded on both: the later stop is the one
    rekey(this.asleep, (r, key) => ({ ...r, pane: key }), (a, b) => (Date.parse(b.since) > Date.parse(a.since) ? b : a));
    rekey(this.known, (r, key) => ({ ...r, pane: key }));
    rekey(this.sessions);
    rekey(this.views, (v) => ({ ...v, machine: v.machine === from ? to : v.machine }));
    rekey(this.queue);
    if (this.savedStatus[from]) {
      this.savedStatus[to] = { ...this.savedStatus[from], ...this.savedStatus[to] };
      delete this.savedStatus[from];
    }
    const m = this.machines.get(from);
    if (m) Object.assign(m, { workspaces: [], tabs: [], panes: [], layouts: {}, sigs: {} });
    this.saveAsleep();
    writeFileSync(this.knownFile, JSON.stringify(this.known, null, 2));
    writeFileSync(join(this.opts.home, "sessions.json"), JSON.stringify(this.sessions, null, 2));
    this.saveViews();
    this.saveQueue();
    this.saveStatus(to, new Map(Object.entries(this.savedStatus[to] ?? {})));
    for (const l of this.remapListeners) l(from, to);
  }

  private saveAutoconnect() {
    writeFileSync(this.autoFile, JSON.stringify({ connected: [...this.autoconnect] }, null, 2));
  }

  private newMachine(meta: HMachine, backend?: TerminalBackend): Machine {
    return { meta, backend, workspaces: [], tabs: [], panes: [], layouts: {}, sigs: {}, lastPoll: 0, failedPolls: 0 };
  }

  async start(pollMs = 1500) {
    await this.reloadMachines();
    this.watch(this.machines.get("local")!);
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), pollMs);
    this.machinesTimer = setInterval(() => void this.reloadMachines().catch(() => {}), this.opts.machinesPollMs ?? 15_000);
  }

  private machinesTimer?: ReturnType<typeof setInterval>;

  /** Sync with Herdr's saved machine list: add new profiles, drop removed ones. Keys stay stable per profile. */
  async reloadMachines() {
    const saved = await this.opts.backend.savedMachines();
    const ids = new Set(saved.map((s) => s.id));
    let changed = false;
    const before = new Map([...this.machines.keys()].map((k) => [k, this.primaryOf(k)]));
    for (const [key, m] of this.machines)
      if (!m.meta.local && !ids.has(m.profileId!)) {
        m.stopWatch?.();
        m.remote?.close(true);
        this.machines.delete(key);
        this.autoconnect.delete(m.profileId!);
        changed = true;
      }
    const known = new Set([...this.machines.values()].map((m) => m.profileId));
    const taken = new Set(this.machines.keys());
    for (const s of saved) {
      if (known.has(s.id)) continue;
      const key = machineKey(s.label, taken);
      const m = this.newMachine({ id: key, label: s.label, target: s.target, local: false, state: "offline", session: s.session });
      m.profileId = s.id;
      if (this.opts.remote) {
        const r = this.opts.remote({ key, label: s.label, target: s.target, session: s.session, backend: s.backend }, () => this.remoteChanged(key));
        m.remote = r.remote;
        m.makeBackend = r.backend;
      } else m.meta.error = "remote machines are not enabled";
      this.machines.set(key, m);
      changed = true;
      // stay connected across restarts: machines the user connected, or whose SSH connection is still up
      if (m.remote && (this.autoconnect.has(s.id) || m.remote.masterAlive?.())) void m.remote.connect().catch(() => {});
    }
    if (changed) {
      // a removed machine that stood for a Herdr: the next route to it takes its ids
      for (const [k, was] of before)
        if (was === k && !this.machines.has(k) && this.identities[k]) {
          const next = [...this.machines.values()].find((m) => !m.meta.local && this.identities[m.meta.id] === this.identities[k]);
          if (next) this.remap(k, next.meta.id);
        }
      this.publish(true);
    }
  }

  /** Save a new SSH machine in Herdr (so the Herdr TUI has it too) and connect to it. */
  async addMachine(target: string, label?: string, session?: string): Promise<HMachine> {
    const t = target.trim();
    if (!t || /\s/.test(t) || t.startsWith("-")) throw new AfError("bad_target", "give an SSH target such as myhost, user@host or ssh://user@host:2222");
    const before = new Set([...this.machines.values()].map((m) => m.profileId));
    try {
      // without a terminal, herdr machine add needs a label: default to the host name
      const host = t.replace(/^ssh:\/\//, "").replace(/^.*@/, "").replace(/:\d+$/, "");
      await this.opts.backend.addMachine(t, label?.trim() || host, session?.trim() || undefined);
    } catch (e) {
      throw new AfError("machine_add_failed", (e as Error).message, 422);
    }
    await this.reloadMachines();
    const added = [...this.machines.values()].find((m) => !m.meta.local && !before.has(m.profileId));
    if (!added) throw new AfError("machine_add_failed", "Herdr saved nothing new; is the machine already in the list?", 409);
    await this.connect(added.meta.id);
    return added.meta;
  }

  /** Remove a machine from Herdr's list. Its remote Herdr server and sessions keep running. */
  async removeMachine(key: string) {
    const m = this.machines.get(key);
    if (!m) throw new AfError("unknown_machine", `no machine ${key}`, 404);
    if (m.meta.local) throw new AfError("local_machine", "the local machine cannot be removed");
    m.remote?.close(true);
    this.autoconnect.delete(m.profileId!);
    this.saveAutoconnect();
    await this.opts.backend.removeMachine(m.profileId!);
    await this.reloadMachines();
    await this.refresh();
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.machinesTimer);
    clearTimeout(this.debounce);
    for (const m of this.machines.values()) {
      m.stopWatch?.();
      m.remote?.close(false); // the SSH connections stay up for the next server run
    }
  }

  /** Called when an agent's turn ends (Herdr status working → done or idle). */
  onTurnEnd(fn: (t: { pane: string; machine: string; agent: string; cwd: string; started?: number; ended: number }) => void) {
    this.turnListeners.add(fn);
    return () => this.turnListeners.delete(fn);
  }
  private turnListeners = new Set<(t: { pane: string; machine: string; agent: string; cwd: string; started?: number; ended: number }) => void>();

  onChange(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private watch(m: Machine) {
    m.stopWatch?.();
    m.stopWatch = m.backend?.watchLifecycle(() => {
      clearTimeout(this.debounce);
      m.lastPoll = 0;
      const p = this.machines.get(this.primaryOf(m.meta.id));
      if (p) p.lastPoll = 0;
      this.debounce = setTimeout(() => void this.refresh(), 80);
    });
  }

  private remoteChanged(key: string) {
    const m = this.machines.get(key)!;
    const r = m.remote!;
    const prev = m.meta;
    m.meta = { ...m.meta, state: r.state, error: r.error };
    const say = this.opts.notify;
    if (say) {
      const src = `machine:${key}`;
      if (r.state === "error" && (prev.state !== "error" || prev.error !== r.error)) say("error", src, `${m.meta.label}: ${r.error ?? "connection failed"}`, `ssh ${m.meta.target} — retrying automatically`);
      else if (r.state === "connecting" && prev.state === "online") {
        const other = this.aliasesOf(this.primaryOf(key)).concat(this.machines.get(this.primaryOf(key)) ?? []).find((x) => x !== m && x.backend);
        say("warn", src, `Lost the connection to ${m.meta.label}; reconnecting${other ? ` (its Herdr is still reached through ${other.meta.label})` : ""}`, r.error);
      }
      else if (r.state === "online" && prev.state !== "online" && m.troubled) say("info", src, `Connected to ${m.meta.label} again`);
      if (r.state === "error" || (r.state === "connecting" && prev.state === "online")) m.troubled = true;
      if (r.state === "online" || r.state === "offline") m.troubled = false;
    }
    if (r.state === "online" && !m.backend && m.makeBackend) {
      m.backend = m.makeBackend();
      this.watch(m);
      m.lastPoll = 0;
      void this.learnIdentity(m);
      void this.refresh();
    }
    if (r.state !== "online" && m.backend) {
      m.stopWatch?.();
      m.stopWatch = undefined;
      m.backend = undefined;
    }
    // the machine this route serves (itself, or the one it is another route to) uses the connection that works now
    const served = this.machines.get(this.primaryOf(key));
    if (served) served.lastPoll = 0;
    if (served && served !== m) void this.refresh();
    // while reconnecting, keep showing the last known workspaces (the UI dims them); forget them on disconnect,
    // unless another route to its Herdr shows them
    if (r.state === "offline" && !this.io(m).via) {
      m.workspaces = [];
      m.tabs = [];
      m.panes = [];
      m.layouts = {};
      m.sigs = {};
    }
    this.publish(true);
  }

  /** Connect a remote machine (no-op for local). Resolves with its state. */
  async connect(key: string): Promise<HMachine> {
    const m = this.machines.get(key);
    if (!m) throw new AfError("unknown_machine", `no machine ${key}. Known: ${[...this.machines.keys()].join(", ")}`, 404);
    if (m.remote) {
      if (m.profileId && !this.autoconnect.has(m.profileId)) {
        this.autoconnect.add(m.profileId);
        this.saveAutoconnect();
      }
      await m.remote.connect().catch(() => {});
      await this.refresh();
    }
    return m.meta;
  }

  /** Stop using a remote machine: end its SSH connection and stop reconnecting it on start. */
  async disconnect(key: string): Promise<HMachine> {
    const m = this.machines.get(key);
    if (!m) throw new AfError("unknown_machine", `no machine ${key}`, 404);
    if (m.meta.local) throw new AfError("local_machine", "the local machine is always connected");
    if (m.profileId) this.autoconnect.delete(m.profileId);
    this.saveAutoconnect();
    m.remote?.close(true);
    await this.refresh();
    return m.meta;
  }

  /** Re-read Herdr on every connected machine. Concurrent calls collapse into one follow-up refresh. */
  refresh(): Promise<void> {
    if (!this.refreshing) {
      const pass = this.refreshPass();
      this.refreshing = pass;
      void pass.finally(() => {
        if (this.refreshing === pass) this.refreshing = undefined;
      });
      return pass;
    }
    // a pass is running, and it may have read the model before whatever the caller just changed: the caller gets a
    // pass that starts after it. Never the running one twice over — Herdr's lifecycle events alone ask for a refresh
    // every ~100 ms, and a caller that awaited the endless chain (start, connect) would wait for it to stop.
    this.queued ??= this.refreshing.then(() => {
      this.queued = undefined;
      return this.refresh();
    });
    return this.queued;
  }

  private async refreshPass() {
    await Promise.all([...this.machines.values()].map((m) => this.refreshOne(m)));
    this.publish();
    void this.drainQueues();
  }

  /**
   * One machine's refresh (never two at once for the same machine: the poll timer and changed() both ask).
   * `again`: what asked changed something the running pass may have read before the change — pass once more when
   * it is done. Only changed() asks that: a routine poll joining a slow pass must not keep it going.
   */
  private refreshOne(m: Machine, again = false): Promise<void> {
    const busy = this.refreshingOne.get(m.meta.id);
    if (busy) {
      if (again) this.refreshAgain.add(m.meta.id);
      return busy;
    }
    const p = (async () => {
      do {
        this.refreshAgain.delete(m.meta.id);
        await this.refreshMachine(m);
        this.publish();
      } while (this.refreshAgain.has(m.meta.id));
    })().finally(() => this.refreshingOne.delete(m.meta.id));
    this.refreshingOne.set(m.meta.id, p);
    return p;
  }

  /**
   * Which agents show a question or approval on screen though Herdr does not report them blocked (gemini is "idle"
   * during its folder-trust dialog and "working" during its ask_user dialog; Herdr misses some claude dialogs too).
   * Every 2.5 s here, 6 s on remote machines; a screen read is one socket call.
   */
  /**
   * How many background tasks each claude pane waits on. Checked when a pane's turn ends (working → done/idle) or
   * is seen first, and every 3 s while it waits on some: a background task starts only during a turn. Pane ids
   * here are Herdr's own (unprefixed), as in the snapshot.
   */
  private async checkBackground(m: Machine, panes: { id: string; agent?: string; agentStatus: string }[]) {
    const state = (m.background ??= new Map());
    const prev = m.since;
    const due = panes.filter((x) => {
      if (!adapterOf(x.agent)?.backgroundTasks || (x.agentStatus !== "done" && x.agentStatus !== "idle")) return false;
      const was = prev?.get(x.id)?.status;
      const st = state.get(x.id);
      return !st || was === "working" || (st.n > 0 && Date.now() - st.at >= 3000);
    });
    for (const x of panes) if (!adapterOf(x.agent)?.backgroundTasks || x.agentStatus === "working" || x.agentStatus === "blocked") state.delete(x.id);
    for (const id of state.keys()) if (!panes.some((x) => x.id === id)) state.delete(id);
    if (due.length) {
      const dirs = new Map<string, string>();
      await Promise.all(
        due.map(async (x) => {
          const procs = await m.backend!.processes(x.id).catch(() => []);
          const pid = procs.find((q) => /(^|\/)claude(\.exe)?$/.test(q.argv[0] ?? ""))?.pid ?? procs.find((q) => q.argv.some((a) => /claude/.test(a)))?.pid;
          const how = this.opts.background ?? BACKGROUND;
          const sid = pid ? how.session(pid) : undefined;
          const dir = sid ? (this.taskDirs.get(sid) ?? how.dir(sid)) : undefined;
          if (sid && dir) this.taskDirs.set(sid, dir);
          if (dir) dirs.set(x.id, dir);
          else state.set(x.id, { n: 0, at: Date.now() });
        }),
      );
      const counts = await (this.opts.background ?? BACKGROUND).count([...new Set(dirs.values())]);
      for (const [pane, dir] of dirs) state.set(pane, { n: counts.get(dir) ?? 0, at: Date.now() });
    }
    return new Map([...state].map(([k, v]) => [k, v.n]));
  }
  private taskDirs = new Map<string, string>();

  /**
   * The same on a remote machine, without holding up the refresh (an SSH round trip): due panes are marked pending,
   * one script runs over the machine's connection (background.ts remoteCheckScript), and its answer is applied on
   * the next refresh, which it starts. Rechecked every 6 s while a pane waits on background work. A failed or slow
   * check counts 0, so nothing waits forever.
   */
  private checkBackgroundRemote(m: Machine, panes: { id: string; agent?: string; agentStatus: string }[]) {
    const state = (m.background ??= new Map());
    const pending = (m.bgPending ??= new Set());
    const prev = m.since;
    for (const x of panes) if (!adapterOf(x.agent)?.backgroundTasks || x.agentStatus === "working" || x.agentStatus === "blocked") (state.delete(x.id), pending.delete(x.id));
    for (const id of state.keys()) if (!panes.some((x) => x.id === id)) state.delete(id);
    // the status change a check is for: once a check for it has answered, it is not due again for it (the turn end
    // waits for the answer, so the saved status still says "working" when the answer is applied)
    const change = (id: string) => `${prev?.get(id)?.status}@${prev?.get(id)?.at ?? ""}`;
    const due = panes.filter((x) => {
      if (!adapterOf(x.agent)?.backgroundTasks || (x.agentStatus !== "done" && x.agentStatus !== "idle") || pending.has(x.id)) return false;
      const was = prev?.get(x.id)?.status;
      const st = state.get(x.id);
      return !st || (was === "working" && st.for !== change(x.id)) || (st.n > 0 && Date.now() - st.at >= 6000);
    });
    const io = this.io(m);
    if (due.length && !m.bgRunning && io.remote && io.backend) {
      for (const x of due) pending.add(x.id);
      const forChange = new Map(due.map((x) => [x.id, change(x.id)]));
      m.bgRunning = true;
      const remote = io.remote;
      const backend = io.backend;
      void (async () => {
        const counts = new Map<string, number>();
        try {
          const entries = await Promise.all(due.map(async (x) => ({ pane: x.id, pids: (await backend.processes(x.id).catch(() => [])).map((q) => q.pid) })));
          const r = await remote.exec(remoteCheckScript(entries), { timeoutMs: 15_000 });
          for (const [k, v] of parseRemoteCounts(r.out.toString())) counts.set(k, v);
        } catch {}
        for (const x of due) {
          state.set(x.id, { n: counts.get(x.id) ?? 0, at: Date.now(), for: forChange.get(x.id) });
          pending.delete(x.id);
        }
        m.bgRunning = false;
        void this.changed(m.meta.id);
      })();
    }
    return new Map([...state].map(([k, v]) => [k, v.n]));
  }

  /**
   * The agent's work has really ended: it is not working, not asking anything, not just given a prompt it has
   * not started on, and not waiting on background work (a Monitor, a background command). For teams and anything
   * else that waits for an agent to finish.
   */
  settled(pane: string) {
    pane = this.canonId(pane);
    const p = this.model.panes.find((x) => x.id === pane);
    return !!p && !!p.agent && !p.asking && !p.background && (p.agentStatus === "done" || p.agentStatus === "idle") && !this.busy(p);
  }

  private async checkAsking(m: Machine) {
    const every = m.meta.local ? 2500 : 6000;
    if (m.askingBusy || Date.now() - (m.askingAt ?? 0) < every) return;
    m.askingBusy = true;
    m.askingAt = Date.now();
    try {
      const next = new Map<string, string>();
      const overlays = new Set<string>();
      for (const p of m.panes) {
        if (!p.agent || p.agentStatus === "blocked" || p.scrolled || p.asleep) continue;
        const st = await this.screenState(p.id).catch(() => ({}) as { menu?: Menu; overlay?: Overlay });
        if (!st.menu && st.overlay && (p.agentStatus === "done" || p.agentStatus === "idle")) {
          // a notice that waits for a key (claude's auto mode billing notice: "Enter to continue"): the turn has not
          // really ended. Counted once seen on two checks in a row, so a screen caught mid-redraw does not count.
          const text = st.overlay.lines.join(" ").replace(/[─-╿▀-▟]/g, " ").replace(/\s+/g, " ").trim();
          if (text && m.overlaySeen?.has(p.id)) next.set(p.id, text.slice(0, 300));
          if (text) overlays.add(p.id);
          continue;
        }
        if (!st.menu) continue;
        const q = [...st.menu.question, ...(st.menu.code ?? [])]
          .join(" ")
          .replace(/[─-╿▀-▟]/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        next.set(p.id, (q || st.menu.options.map((o) => o.label).join(" / ")).slice(0, 300) || "a question");
      }
      const changed = next.size !== (m.asking?.size ?? 0) || [...next].some(([k, v]) => m.asking?.get(k) !== v);
      m.asking = next;
      m.overlaySeen = overlays;
      if (changed) {
        m.panes = m.panes.map((x) => ({ ...x, asking: next.get(x.id) || undefined }));
        m.workspaces = m.workspaces.map((ws) => ({ ...ws, agentStatus: workspaceStatus(m.panes.filter((x) => x.workspaceId === ws.id), ws.agentStatus) }));
        this.publish();
      }
    } finally {
      m.askingBusy = false;
    }
  }

  private async refreshMachine(m: Machine) {
    // another route to a machine's Herdr: its panes are that machine's (refreshed under it, through this route when
    // that machine's own connection is down)
    if (!m.meta.local && this.primaryOf(m.meta.id) !== m.meta.id) {
      if (m.panes.length || m.workspaces.length) Object.assign(m, { workspaces: [], tabs: [], panes: [], layouts: {}, sigs: {} });
      return;
    }
    const io = this.io(m);
    const backend = io.backend;
    if (!backend) return; // remote and not connected: the last known model stays until it disconnects
    if (!m.meta.local && Date.now() - m.lastPoll < (this.opts.remotePollMs ?? 3000)) return;
    m.lastPoll = Date.now();
    try {
      const key = m.meta.id;
      const p = (id: string) => (key === "local" ? id : `${key}${MACHINE_SEP}${id}`);
      const snap = await backend.snapshot();
      const layouts: Record<string, HLayout> = {};
      const stale: string[] = [];
      for (const t of snap.tabs) {
        const old = m.layouts[p(t.id)];
        if (old && m.sigs[t.id] === snap.layoutSigs[t.id]) layouts[p(t.id)] = old;
        else stale.push(t.id);
      }
      const fresh = await Promise.all(stale.map((id) => backend.exportLayout(id).catch(() => undefined)));
      const prefixTree = (n: LayoutNode): LayoutNode => (n.type === "pane" ? { type: "pane", paneId: p(n.paneId) } : { ...n, first: prefixTree(n.first), second: prefixTree(n.second) });
      stale.forEach((id, i) => {
        const l = fresh[i];
        if (!l) return;
        layouts[p(id)] = { ...l, tabId: p(id), root: prefixTree(l.root), focusedPaneId: l.focusedPaneId ? p(l.focusedPaneId) : undefined };
        m.sigs[id] = snap.layoutSigs[id] ?? "";
      });
      for (const id of Object.keys(m.sigs)) if (!snap.tabs.some((t) => t.id === id)) delete m.sigs[id];
      m.workspaces = snap.workspaces.map((w) => ({ ...w, machine: key, id: p(w.id), activeTabId: w.activeTabId ? p(w.activeTabId) : undefined }));
      m.tabs = snap.tabs.map((t) => ({ ...t, id: p(t.id), workspaceId: p(t.workspaceId) }));
      snap.panes = this.overlayAsleep(key, snap.panes, p);
      this.checkRestored(key, snap.panes, p);
      // background work claude still waits on after its turn ended (local only: see background.ts)
      const bg = m.meta.local ? await this.checkBackground(m, snap.panes) : io.remote ? this.checkBackgroundRemote(m, snap.panes) : new Map<string, number>();
      const bgPending = m.bgPending ?? new Set<string>();
      // when each agent's status changed: "finished" in Needs you means finished after the user last looked.
      // Saved across restarts: a status that changed while the server was down changed now. The status tracked is
      // the effective one: done/idle while background work runs counts as "background", not done.
      const since = (m.since ??= new Map(Object.entries(this.savedStatus[key] ?? {})));
      const active = (m.activeSince ??= new Map());
      const now = new Date().toISOString();
      let changed = false;
      for (const x of snap.panes) {
        const eff = effectiveStatus(x.agentStatus, bg.get(x.id) ?? 0);
        const was = since.get(x.id);
        // a remote pane just went done while its background check is on its way: not finished until it answers
        if (bgPending.has(x.id) && (eff === "done" || eff === "idle") && (was?.status === "working" || was?.status === "background")) continue;
        if (eff === "working" || eff === "background") {
          if (!active.has(x.id)) active.set(x.id, was && was.status !== eff ? Date.now() : (Date.parse(was?.at ?? "") || Date.now()));
        }
        if (!was || was.status !== eff) {
          since.set(x.id, { status: eff, at: was ? now : undefined });
          changed = true;
          // the work ended (working or waiting on background work → done/idle): tell who wants to know, with when it
          // began. Wake-ups between monitor events (background → working → background) are not ends.
          if ((was?.status === "working" || was?.status === "background") && x.agent && (eff === "done" || eff === "idle")) {
            const started = active.get(x.id);
            for (const l of this.turnListeners) l({ pane: p(x.id), machine: key, agent: x.agent, cwd: x.cwd, started, ended: Date.parse(now) });
          }
        }
        if (eff !== "working" && eff !== "background") active.delete(x.id);
      }
      for (const id of since.keys())
        if (!snap.panes.some((x) => x.id === id)) {
          since.delete(id);
          active.delete(id);
          changed = true;
        }
      if (changed) this.saveStatus(key, since);
      let lastChanged = false;
      const previous = new Map(m.panes.map((pane) => [pane.id, pane]));
      m.panes = snap.panes.map((x) => {
        const id = p(x.id);
        let last = this.last[id];
        if (x.agent) {
          // another agent started here: the conversation remembered before it is not what this pane shows any more
          if (last && last.agent !== x.agent) {
            delete this.last[id];
            lastChanged = true;
          }
          return { ...x, machine: key, id, tabId: p(x.tabId), workspaceId: p(x.workspaceId), statusAt: since.get(x.id)?.at, asking: m.asking?.get(id) || undefined, ...(bg.get(x.id) ? { background: bg.get(x.id) } : {}) };
        }
        const before = previous.get(id);
        if (before?.agent && AGENT_KINDS.some((kind) => kind === before.agent)) {
          last = this.last[id] = {
            ...(last?.agent === before.agent ? last : { agent: before.agent, at: this.now() }),
            name: before.agentName ?? last?.name,
            exit: { cwd: before.cwd, title: before.title, session: before.session ?? x.session },
          };
          lastChanged = true;
        }
        return { ...x, machine: key, id, tabId: p(x.tabId), workspaceId: p(x.workspaceId), statusAt: since.get(x.id)?.at, asking: m.asking?.get(id) || undefined, ...(bg.get(x.id) ? { background: bg.get(x.id) } : {}), ...(last ? { lastAgent: last.agent } : {}) };
      });
      {
        // a pane that is gone takes its remembered conversation with it (its machine answered the poll: it is gone)
        const live = new Set(m.panes.map((x) => x.id));
        for (const id of Object.keys(this.last))
          if (splitId(id).machine === key && !live.has(id)) {
            delete this.last[id];
            lastChanged = true;
          }
        if (lastChanged) writeFileSync(this.lastFile, JSON.stringify(this.last, null, 2));
      }
      m.workspaces = m.workspaces.map((ws) => ({ ...ws, agentStatus: workspaceStatus(m.panes.filter((x) => x.workspaceId === ws.id), ws.agentStatus) }));
      void this.checkAsking(m);
      m.layouts = layouts;
      if (m.meta.local && m.failedPolls > 0) this.opts.notify?.("info", "herdr", "Herdr is responding again");
      m.failedPolls = 0;
      {
        // forget this machine's viewers whose pane is gone (a remote file's viewer is a pane on its machine)
        const live = new Set(m.panes.map((x) => x.id));
        let dropped = false;
        for (const id of Object.keys(this.views))
          if (splitId(id).machine === key && !live.has(id)) {
            delete this.views[id];
            dropped = true;
          }
        if (dropped) this.saveViews();
      }
    } catch (e) {
      m.failedPolls++;
      if (m.failedPolls >= 2) void (this.io(m).via ?? m).remote?.verify?.();
      if (m.meta.local && m.failedPolls === 1) this.opts.notify?.("error", "herdr", "Herdr is not responding", `${(e as Error).message} — is the Herdr server running?`);
      if (m.failedPolls === 1 || m.failedPolls % 20 === 0) console.error(`herdr refresh (${m.meta.id}):`, (e as Error).message);
    }
  }

  private publish(force = false) {
    const ms = [...this.machines.values()];
    this.model = {
      machines: ms.map((m) => this.metaOf(m)),
      workspaces: ms.flatMap((m) => m.workspaces),
      tabs: ms.flatMap((m) => m.tabs),
      panes: ms.flatMap((m) => m.panes),
      layouts: Object.assign({}, ...ms.map((m) => m.layouts)),
    };
    const json = JSON.stringify([this.model, this.views, this.queue]);
    if (force || json !== this.lastJson) {
      this.lastJson = json;
      for (const l of this.listeners) l();
    }
  }

  /** A machine as the UI and the API see it: another route is marked; one served through another route is online. */
  private metaOf(m: Machine): HMachine {
    if (m.meta.local) return m.meta;
    const primary = this.primaryOf(m.meta.id);
    if (primary !== m.meta.id) return { ...m.meta, aliasOf: primary };
    const via = this.io(m).via;
    return via ? { ...m.meta, state: "online", error: undefined, via: via.meta.id } : m.meta;
  }

  private saveViews() {
    writeFileSync(this.viewsFile, JSON.stringify(this.views, null, 2));
  }

  /** Which machine and backend an id belongs to, and the id Herdr knows it by. */
  route(id: string) {
    const { machine: given, raw } = splitId(id);
    const machine = this.primaryOf(given); // an id on another route to a machine's Herdr: the same pane
    const m = this.machines.get(machine);
    if (!m) throw new AfError("unknown_machine", `no machine ${machine}`, 404);
    const io = this.io(m);
    if (!io.backend) throw new AfError("machine_offline", `${m.meta.label} is not connected${m.meta.error ? `: ${m.meta.error}` : ""}`, 503);
    const p = (x: string) => (machine === "local" ? x : `${machine}${MACHINE_SEP}${x}`);
    return { m, backend: io.backend, remote: io.remote, raw, local: m.meta.local, prefix: p };
  }

  private pane(id: string) {
    const c = this.canonId(id); // an id on another route to its machine's Herdr: the same pane
    const p = this.model.panes.find((x) => x.id === c);
    if (!p) throw new AfError("unknown_pane", `no Herdr pane ${id}. Run af ls to see panes.`, 404);
    return p;
  }

  /**
   * Something changed on `machine` (a pane split, a file shown): refresh that machine now, not the others — a remote
   * machine that does not answer holds its refresh for 10 s, and the caller is about to use the new pane.
   */
  private async changed(machine = "local") {
    const m = this.machines.get(this.primaryOf(machine)) ?? this.machines.get("local");
    if (!m) return;
    m.lastPoll = 0;
    this.lastJson = "";
    // this machine only: the others (a remote that does not answer holds its own pass for 10 s) are not the caller's
    await this.refreshOne(m, true).catch(() => {});
    this.publish();
    void this.drainQueues();
  }

  // -------------------------------------------------------------------------------------------
  // operations (used by the UI and by agents through the af CLI)

  async split(pane: string, direction: SplitDirection, opts: { cwd?: string; ratio?: number } = {}) {
    const base = this.pane(pane);
    const r = this.route(pane);
    const res = await r.backend.splitPane(r.raw, direction, opts.cwd ?? base.cwd, r.local ? this.opts.paneEnv() : {}, opts.ratio);
    await this.changed(r.m.meta.id);
    return { paneId: r.prefix(res.paneId), tabId: r.prefix(res.tabId) };
  }

  async close(pane: string) {
    this.pane(pane);
    const r = this.route(pane);
    await r.backend.closePane(r.raw);
    if (this.views[pane]) {
      delete this.views[pane];
      this.saveViews();
    }
    await this.changed(r.m.meta.id);
  }

  async newTab(workspaceId: string, cwd?: string) {
    const ws = this.model.workspaces.find((w) => w.id === workspaceId);
    if (!ws) throw new AfError("unknown_workspace", `no Herdr workspace ${workspaceId}`, 404);
    const r = this.route(workspaceId);
    const anyPane = this.model.panes.find((p) => p.workspaceId === workspaceId);
    const res = await r.backend.createTab(r.raw, cwd ?? anyPane?.cwd ?? (r.local ? (process.env.HOME ?? "/") : (r.remote?.home ?? "/")), "shell", r.local ? this.opts.paneEnv() : {});
    await this.changed(r.m.meta.id);
    return { paneId: r.prefix(res.paneId), tabId: r.prefix(res.tabId) };
  }

  async newWorkspace(label: string, cwd: string | undefined, machine = "local") {
    machine = this.primaryOf(machine);
    const m = this.machines.get(machine);
    const io = m ? this.io(m) : {};
    if (!m || !io.backend) throw new AfError("machine_offline", `${machine} is not connected`, 503);
    let dir = cwd?.trim() || (m.meta.local ? (process.env.HOME ?? "/") : (io.remote?.home ?? "~"));
    if (m.meta.local && !existsSync(dir)) throw new AfError("bad_cwd", `${dir} does not exist`);
    if (!m.meta.local) {
      if (dir === "~" || dir.startsWith("~/")) dir = `${io.remote?.home ?? ""}${dir.slice(1)}`;
      const r = await io.remote!.exec(`test -d ${sq(dir)} && echo ok`);
      if (r.out.toString().trim() !== "ok") throw new AfError("bad_cwd", `${dir} does not exist on ${m.meta.label}`);
    }
    const r = await io.backend.createWorkspace(label.trim() || basename(dir) || "workspace", dir);
    await this.changed(machine);
    const p = (x: string) => (machine === "local" ? x : `${machine}${MACHINE_SEP}${x}`);
    // the folder next to the shell, so the workspace opens on its files (on an SSH machine: read over SSH)
    let folderPane: string | undefined;
    try {
      folderPane = (await this.show({ target: dir, of: p(r.paneId), split: "right" }, "user")).paneId;
    } catch {}
    return { workspaceId: p(r.workspaceId), tabId: p(r.tabId), paneId: p(r.paneId), folderPane };
  }

  /** Rename a workspace (in Herdr, so the Herdr TUI shows the new name too). */
  async renameWorkspace(workspaceId: string, label: string) {
    if (!this.model.workspaces.some((w) => w.id === workspaceId)) throw new AfError("unknown_workspace", `no Herdr workspace ${workspaceId}`, 404);
    const name = label.replace(/\s+/g, " ").trim();
    if (!name) throw new AfError("empty_name", "a workspace needs a name");
    if (name.length > 80) throw new AfError("long_name", "keep the name under 80 characters");
    const r = this.route(workspaceId);
    await r.backend.renameWorkspace(r.raw, name);
    await this.changed(r.m.meta.id);
    return { workspace: workspaceId, label: name };
  }

  /** Close a workspace and stop everything running in it. */
  async closeWorkspace(workspaceId: string) {
    if (!this.model.workspaces.some((w) => w.id === workspaceId)) throw new AfError("unknown_workspace", `no Herdr workspace ${workspaceId}`, 404);
    const r = this.route(workspaceId);
    try {
      await r.backend.closeWorkspace(r.raw);
    } catch (e) {
      // a repo workspace with linked worktree workspaces must be closed as a group
      if (!/group/i.test((e as Error).message)) throw new AfError("close_failed", (e as Error).message);
      await r.backend.closeWorkspace(r.raw, true);
    }
    for (const id of Object.keys(this.views)) if (!this.model.panes.some((p) => p.id === id && p.workspaceId !== workspaceId)) delete this.views[id];
    this.saveViews();
    await this.changed(r.m.meta.id);
  }

  async closeTab(tabId: string) {
    const r = this.route(tabId);
    await r.backend.closeTab(r.raw);
    await this.changed(r.m.meta.id);
  }

  async setRatio(tabId: string, path: boolean[], ratio: number) {
    if (!(ratio > 0.05 && ratio < 0.95)) throw new AfError("bad_ratio", "ratio must be between 0.05 and 0.95");
    const r = this.route(tabId);
    await r.backend.setSplitRatio(r.raw, path, ratio);
    await this.changed(r.m.meta.id);
  }

  /** Type nothing into this pane on agent-flow's own account (notices, queued messages) until released. */
  hold(pane: string, on: boolean) {
    if (on) this.held.add(pane);
    else this.held.delete(pane);
  }

  /** The user pressed a key in this pane's web terminal. */
  noteTyped(pane: string) {
    this.typedAt.set(pane, Date.now());
  }

  /** When the user last pressed a key in this pane's web terminal (ms), if they did since the server started. */
  lastTyped(pane: string) {
    return this.typedAt.get(pane);
  }

  /**
   * Whether the user is typing to this agent in its terminal: text in its input box (typed in the web terminal or in
   * Herdr), or a key pressed in the web terminal in the last few seconds (text being composed with an input method
   * is not in the box yet). Text agent-flow types now would join theirs and go out with it, half written.
   */
  async userTyping(pane: string) {
    const at = this.typedAt.get(pane);
    if (at && Date.now() - at < (this.opts.typingQuietMs ?? 4000)) return true;
    const r = this.route(pane);
    const box = inputText(this.pane(pane).agent, await r.backend.readScreen(r.raw, true).catch(() => ""));
    return !!box;
  }

  /**
   * Type a message into the agent and press Enter. byUser: the user sent it (from the message box): it goes now.
   * Otherwise (agent-flow's own notices and messages, queued messages) not while the user types in the terminal.
   */
  async prompt(pane: string, text: string, byUser = false) {
    if (this.pane(pane).asleep) await this.wake(pane);
    const r = this.route(pane);
    // typed text + Enter would answer a question, approval or notice on screen (Herdr does not always see them)
    const st = await this.screenState(pane);
    if (st.menu || st.overlay) throw new AfError("agent_asking", "the agent is showing a question or a notice; answer it first", 409);
    if (!byUser && this.held.has(pane)) throw new AfError("held", "agent-flow is replacing this agent; try again in a moment", 409);
    if (!byUser && (await this.userTyping(pane))) throw new AfError("user_typing", "the user is typing to this agent in its terminal; try again when they have sent it", 409);
    await r.backend.prompt(r.raw, text);
    this.promptedAt.set(pane, Date.now());
    if (adapterOf(this.pane(pane).agent)?.submitCheck) await this.submitIfLeft(pane, text);
  }

  /**
   * gemini takes an Enter that comes right after pasted text as part of the paste, so a prompt can stay in its box
   * unsent (seen with Gemini CLI 0.66 right after it starts). If the box still holds the start of the text a moment
   * later, press Enter once more.
   */
  private async submitIfLeft(pane: string, text: string) {
    const p = this.pane(pane);
    const r = this.route(pane);
    const norm = (t: string) => t.replace(/\s+/g, " ").trim();
    const head = norm(text).slice(0, 24);
    // the box can read empty for a moment before the pasted text is drawn: watch it for a while, and press Enter
    // only when the text has stayed in it for half a second (being sent, it leaves at once)
    const until = Date.now() + (this.opts.submitCheckMs ?? 3000);
    let seenAt = 0;
    while (Date.now() < until) {
      await Bun.sleep(200);
      const box = inputText(p.agent, await r.backend.readScreen(r.raw, true).catch(() => ""));
      if (box === undefined) return; // the box is gone: the agent took it (or shows something else)
      if (box && norm(box).startsWith(head)) {
        if (!seenAt) seenAt = Date.now();
        else if (Date.now() - seenAt >= 500) return void (await r.backend.sendKeys(r.raw, ["enter"]));
      } else seenAt = 0;
    }
  }


  /**
   * Send a message into the agent's running turn now, as its own "send now" does (its adapter's steerNow): type it with
   * Enter, then, when the agent shows it waiting, press its send-now key. An agent that was not working just gets
   * the message.
   */
  async steerNow(pane: string, text: string) {
    const p = this.pane(pane);
    await this.prompt(pane, text, true);
    const how = adapterOf(p.agent)?.steerNow;
    if (!how) return { sentNow: true };
    const r = this.route(pane);
    for (let i = 0; i < (this.opts.steerPolls ?? 20); i++) {
      await Bun.sleep(150);
      if (how.waiting.test(await r.backend.readScreen(r.raw))) {
        if (!how.keys.length) return { sentNow: false }; // the agent holds it until its turn ends (gemini)
        await r.backend.sendKeys(r.raw, how.keys);
        return { sentNow: true };
      }
    }
    return { sentNow: false }; // taken in already (codex between tool calls), or the agent was not working
  }

  /**
   * Free to be typed to: an agent pane that is not working, not asking anything, and was not just given a prompt it
   * has not started on yet. (Typing also checks the screen for a menu or notice: see prompt.)
   */
  isFree(pane: string) {
    pane = this.canonId(pane);
    const p = this.model.panes.find((x) => x.id === pane);
    return !!p && !!p.agent && !p.asking && !p.scrolled && !this.busy(p) && !this.held.has(pane);
  }

  /** When agent-flow last typed a prompt into the pane (ms), if it did. */
  promptedAtMs(pane: string) {
    return this.promptedAt.get(pane);
  }

  /** Working, asking, or just given a prompt that Herdr has not seen it start on yet. */
  private busy(p: HPane) {
    if (p.agentStatus === "working" || p.agentStatus === "blocked") return true;
    const at = this.promptedAt.get(p.id);
    return !!at && Date.now() - at < 15_000 && !(p.statusAt && Date.parse(p.statusAt) >= at);
  }

  // -------------------------------------------------------------------------------------------
  // the message queue: what the user sends to a working claude or gemini waits here, and goes out when the turn
  // ends (codex takes it into the turn itself: see JOINS_TURN). Steering sends it at once: each agent takes text
  // typed during a turn into that turn (claude and omp after the current tool call, codex right away).

  /** Send now if the agent is free, else queue it for the end of its turn (or steer: send now regardless). */
  async send(pane: string, body: string, files: string[], mode: "auto" | "queue" | "steer" = "auto") {
    const p = this.pane(pane);
    const text = composePrompt(body, files);
    if (!text) throw new AfError("empty", "nothing to send");
    // an agent that exited (its process is gone, a shell is what is left): a message starts it again, on the
    // conversation it had, and goes out when it is up (as a sleeping agent does)
    if (!p.agent && !this.asleep[pane]) {
      if (!this.last[pane]) throw new AfError("no_agent", `pane ${pane} has no agent to prompt`);
      const item: QueuedMessage = { id: Math.random().toString(36).slice(2, 10), body: body.trim(), files, at: this.now() };
      (this.queue[pane] ??= []).push(item);
      this.saveQueue();
      void this.resumeExited(pane).catch((e) => this.opts.notify?.("error", `resume:${pane}`, `could not start ${this.last[pane]?.agent ?? "the agent"} in ${pane} again`, (e as Error).message));
      return { queued: item, waking: true };
    }
    if (!p.agent) throw new AfError("no_agent", `pane ${pane} has no agent to prompt`);
    const waiting = this.queue[pane]?.length ?? 0;
    const busy = this.busy(p) || waiting > 0;
    if (mode === "steer" && this.busy(p)) return { sent: text, ...(await this.steerNow(pane, text)) };
    // codex takes text typed during its turn into that turn (it submits at the next tool call): type it in now,
    // which is what the user gets typing in codex itself. Behind queued messages it keeps its place in line.
    if (mode === "auto" && busy && waiting === 0 && JOINS_TURN[p.agent]) {
      const typed = await this.prompt(pane, text, true).then(
        () => true,
        (e) => {
          // a question or notice on screen takes the text as an answer: it waits for the end of the turn instead
          if (e instanceof AfError && e.code === "agent_asking") return false;
          throw e;
        },
      );
      if (typed) return { sent: text };
    }
    // stopped for being idle: it waits in the queue while the agent starts again (that takes seconds), then goes out
    if (mode === "queue" || (mode === "auto" && busy) || p.asleep) {
      const item: QueuedMessage = { id: Math.random().toString(36).slice(2, 10), body: body.trim(), files, at: this.now() };
      (this.queue[pane] ??= []).push(item);
      this.saveQueue();
      if (p.asleep) void this.drainQueues();
      return { queued: item, ...(p.asleep ? { waking: true } : {}) };
    }
    await this.prompt(pane, text, true);
    return { sent: text };
  }

  /** Send a queued message now, into the agent's current turn. */
  async steer(pane: string, id: string) {
    const list = this.queue[pane] ?? [];
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) throw new AfError("not_queued", "that message is not in the queue any more", 404);
    const item = list[i]!;
    const text = composePrompt(item.body, item.files);
    const p = this.pane(pane);
    // throws (and keeps it queued) if the agent is asking something
    const r = this.busy(p) ? await this.steerNow(pane, text) : (await this.prompt(pane, text, true), { sentNow: true });
    list.splice(i, 1);
    this.saveQueue();
    return { sent: text, ...r };
  }

  /** Mark a queued message as sent on a channel between two agents (channels.ts). */
  tagQueued(pane: string, id: string, tag: { channel: string; from: string }) {
    const q = (this.queue[this.canonId(pane)] ?? []).find((x) => x.id === id);
    if (!q) return;
    Object.assign(q, tag);
    this.saveQueue();
  }

  /** Take a message out of the queue (to delete it, or to edit it in the composer). */
  unqueue(pane: string, id: string) {
    const list = this.queue[pane] ?? [];
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) throw new AfError("not_queued", "that message is not in the queue any more", 404);
    const [item] = list.splice(i, 1);
    this.saveQueue();
    return item!;
  }

  private saveStatus(machine: string, since: Map<string, { status: string; at?: string }>) {
    this.savedStatus[machine] = Object.fromEntries(since);
    clearTimeout(this.statusSave);
    this.statusSave = setTimeout(() => {
      try {
        writeFileSync(this.statusFile, JSON.stringify(this.savedStatus));
      } catch {}
    }, 1000);
  }

  private saveQueue() {
    for (const k of Object.keys(this.queue)) if (!this.queue[k]!.length) delete this.queue[k];
    writeFileSync(this.queueFile, JSON.stringify(this.queue, null, 2));
    this.publish(true);
  }

  /** Deliver the next queued message to each agent that has finished its turn. */
  private async drainQueues() {
    for (const [pane, list] of Object.entries(this.queue)) {
      if (!list.length || this.draining.has(pane)) continue;
      const p = this.model.panes.find((x) => x.id === pane);
      if (!p) {
        // the pane is gone (not just out of sight on a disconnected machine): its queue has no one to go to
        const m = this.machines.get(this.primaryOf(splitId(pane).machine));
        if (m && this.io(m).backend && m.lastPoll > 0 && m.failedPolls === 0) {
          delete this.queue[pane];
          this.saveQueue();
        }
        continue;
      }
      if (!p.agent || this.busy(p) || this.held.has(pane)) continue;
      // after a delivery (or a failed try), wait until the agent has taken it up (its status changed since), or 30 s
      const last = Math.max(this.queueSentAt.get(pane) ?? 0, this.promptedAt.get(pane) ?? 0);
      if (last && Date.now() - last < 30_000 && !(p.statusAt && Date.parse(p.statusAt) >= last && p.agentStatus !== "unknown")) continue;
      this.draining.add(pane);
      try {
        const item = list[0]!;
        await this.prompt(pane, composePrompt(item.body, item.files));
        this.queueSentAt.set(pane, Date.now());
        if (this.queue[pane]?.[0]?.id === item.id) this.queue[pane]!.shift();
        this.saveQueue();
      } catch (e) {
        // asking something, or unreachable: try again later (the user typing to it: as soon as they stop)
        if ((e as AfError).code !== "user_typing") this.queueSentAt.set(pane, Date.now());
        if (!["agent_asking", "user_typing", "held"].includes((e as AfError).code)) this.opts.notify?.("warn", `queue:${pane}`, `A queued message for ${pane} could not be sent yet`, (e as Error).message);
      } finally {
        this.draining.delete(pane);
      }
    }
  }

  /** Clear what is typed in the agent's own input box (its clear keys, only when there is text: see controls.ts). */
  async clearBox(pane: string) {
    const p = this.pane(pane);
    if (p.asleep) return false;
    const r = this.route(pane);
    let text: string | undefined = inputText(p.agent, await r.backend.readScreen(r.raw, true));
    if (!text) return false;
    const how = clearBoxKeys(p.agent);
    // per line: again while text is left and the last round changed it (a long draft: at most 40 rounds)
    for (let round = 0; round < (how.perLine ? 40 : 1); round++) {
      await r.backend.sendKeys(r.raw, how.keys);
      const before: string = text;
      for (let i = 0; i < 15; i++) {
        await Bun.sleep(60);
        text = inputText(p.agent, await r.backend.readScreen(r.raw, true));
        if (!text || text !== before) break;
      }
      if (!text || text === before) break;
    }
    return true;
  }

  /** Stop, rewind, clear or exit an agent, with the keys its own terminal uses for that (see controls.ts). */
  async control(pane: string, action: string) {
    let p = this.pane(pane);
    const steps = controlSteps(p.agent, action);
    if (p.asleep) {
      // stopped for being idle: exiting forgets it (the pane is a shell again); a rewind starts it again first;
      // nothing runs to stop or clear
      if (action === "exit") {
        await this.forgetAsleep(pane);
        return { action, agent: p.agent, hint: undefined };
      }
      if (action !== "rewind") return { action, agent: p.agent, hint: undefined };
      await this.wake(pane);
      p = this.pane(pane);
    }
    const r = this.route(pane);
    for (const st of steps) {
      if ("wait" in st) await Bun.sleep(st.wait);
      else if ("clearBox" in st) await this.clearBox(pane);
      else if ("keys" in st) await r.backend.sendKeys(r.raw, st.keys);
      else {
        await r.backend.sendText(r.raw, st.text);
        await Bun.sleep(120);
        await r.backend.sendKeys(r.raw, ["enter"]);
      }
    }
    // a rewind picker or an exit changes the screen: look again soon
    this.lastJson = "";
    return { action, agent: p.agent, hint: action === "rewind" ? adapterOf(p.agent)?.rewindHint : undefined };
  }

  async sendKeys(pane: string, keys: string[]) {
    this.pane(pane);
    const ok = keys.every((k) => /^(esc|escape|enter|tab|shift\+tab|space|up|down|left|right|backspace|pageup|pagedown|home|end|ctrl\+[a-z])$/.test(k));
    if (!ok || !keys.length) throw new AfError("bad_keys", "allowed keys: esc, enter, tab, shift+tab, space, arrows, backspace, page up/down, home, end, ctrl+<letter>");
    const r = this.route(pane);
    await r.backend.sendKeys(r.raw, keys);
  }

  /** Store an attachment where the pane's agent can read it: locally, or on the pane's remote machine. */
  async saveAttachment(pane: string, bytes: Uint8Array, name: string) {
    const r = pane ? this.route(pane) : undefined;
    if (!r || r.local) return { path: saveLocal(this.opts.home, bytes, name), name, size: bytes.length, remote: false };
    const { date, id } = stamp();
    const res = await r.remote!.exec(`d="$HOME/.agent-flow/attachments/${date}"; mkdir -p "$d" && cat > "$d/${id}-"${sq(name)} && echo "$d/${id}-"${sq(name)}`, { stdin: bytes, timeoutMs: 120_000 });
    const path = res.out.toString().trim();
    if (res.code !== 0 || !path) throw new AfError("upload_failed", `could not store the file on ${r.m.meta.label}: ${res.err}`);
    return { path, name, size: bytes.length, remote: true };
  }

  /** The option menu an agent is showing (a question, an approval), if any. */
  async menu(pane: string): Promise<Menu | undefined> {
    return (await this.screenState(pane)).menu;
  }

  /** What the agent shows besides its conversation: an option menu, or a panel/notice instead of its input box. */
  /** The pane's visible screen (with colour codes when `ansi`). */
  async visible(pane: string, ansi = false) {
    this.pane(pane);
    const r = this.route(pane);
    return r.backend.readScreen(r.raw, ansi);
  }

  /** Press keys in a pane (no checks: for agent-flow's own key sequences). */
  async press(pane: string, keys: string[]) {
    const r = this.route(pane);
    await r.backend.sendKeys(r.raw, keys);
  }

  /** Type text into a pane without pressing Enter. */
  async typeText(pane: string, text: string) {
    const r = this.route(pane);
    await r.backend.sendText(r.raw, text);
  }

  async screenState(pane: string): Promise<{ menu?: Menu; overlay?: Overlay }> {
    // the visible screen: "recent-unwrapped" joins full-width rows, and dialog rows are padded to full width
    const p = this.pane(pane);
    if (p.scrolled || p.asleep) return {}; // the viewport shows history, or a shell where the agent was
    const r = this.route(pane);
    const screen = await r.backend.readScreen(r.raw);
    const menu = parseMenu(screen, p.agent);
    return menu ? { menu } : { overlay: screenOverlay(screen, p.agent) };
  }

  /**
   * Pick option `index` of the menu on screen, as a user would with the arrow keys and Enter. `label` must
   * still match, so a menu that changed in the meantime is not answered by mistake. `text` fills in a
   * free-text option ("Type something.", "No, and tell Claude what to do differently").
   */
  /**
   * Pick option `index`. `key` confirms with another key the dialog names instead of Enter (claude's /model: "s to
   * use this session only"); `setting` first moves the dialog's ←/→ setting to that value (claude's effort).
   */
  async choose(pane: string, index: number, label: string, text?: string, opts: { key?: string; setting?: string } = {}) {
    const menu = await this.menu(pane);
    if (!menu) throw new AfError("no_menu", "the agent is not showing a menu any more", 409);
    const opt = menu.options[index];
    if (!opt || (label && opt.label !== label)) throw new AfError("menu_changed", "the menu changed; look again", 409);
    if (opts.key && !menu.extraKeys?.some((k) => k.key === opts.key)) throw new AfError("bad_key", `the dialog does not offer the key ${opts.key}`);
    const r = this.route(pane);
    if (opts.setting && menu.setting?.levels && opts.setting !== menu.setting.value) {
      const from = menu.setting.levels.findIndex((l) => l.toLowerCase() === menu.setting!.value.toLowerCase());
      const to = menu.setting.levels.findIndex((l) => l.toLowerCase() === opts.setting!.toLowerCase());
      if (from < 0 || to < 0) throw new AfError("bad_setting", `${opts.setting} is not one of ${menu.setting.levels.join(", ")}`);
      await r.backend.sendKeys(r.raw, Array(Math.abs(to - from)).fill(to > from ? "right" : "left"));
      await Bun.sleep(120);
    }
    const keys = keysToChoose(menu, index);
    if (opts.key) keys.splice(keys.length - 1, 1, opts.key); // the arrows, then the dialog's own key instead of Enter
    const agent = this.model.panes.find((p) => p.id === pane)?.agent;
    if (text?.trim() && opt.freeText && agent === "codex") {
      // codex's "No, and tell Codex what to do differently": Enter turns the request down and gives back its input
      // box (no text field in the dialog; typed at once, the first letters were lost and the rest not sent). Then the
      // text is sent as any message is (an Enter right after typed text is not taken: checked live, codex 0.172)
      await r.backend.sendKeys(r.raw, keys);
      for (let i = 0; i < 40; i++) {
        await Bun.sleep(150);
        if (inputText(agent, await this.visible(pane, true).catch(() => "")) !== undefined) break;
      }
      // Herdr refuses a prompt while it still sees the dialog ("blocked and requires interactive input"), a moment more
      const line = text.replace(/[\r\n]+/g, " ").trim();
      for (let i = 0; ; i++) {
        try {
          await r.backend.prompt(r.raw, line);
          break;
        } catch (e) {
          if (i >= 30 || !/blocked|interactive input/i.test((e as Error).message)) throw e;
          await Bun.sleep(300);
        }
      }
      this.promptedAt.set(pane, Date.now());
    } else if (text?.trim() && opt.freeText) {
      if (keys.length > 1) await r.backend.sendKeys(r.raw, keys.slice(0, -1));
      await r.backend.sendText(r.raw, text.replace(/[\r\n]+/g, " ").trim());
      await r.backend.sendKeys(r.raw, ["enter"]);
    } else await r.backend.sendKeys(r.raw, keys);
    return { keys, option: opt.label };
  }

  async read(pane: string, lines = 120) {
    this.pane(pane);
    const r = this.route(pane);
    return r.backend.readPane(r.raw, lines);
  }

  openTerminal(pane: string, mode: "control" | "observe", cols: number, rows: number, sink: TerminalSink): TerminalStream {
    const r = this.route(pane);
    return r.backend.openTerminal(r.raw, mode, cols, rows, sink);
  }

  // -------------------------------------------------------------------------------------------
  // agents stopped for being idle (sleep.ts decides which; here they are stopped, shown, and started again)

  asleepRecord(pane: string): SleepRecord | undefined {
    return this.asleep[pane];
  }

  knownAgent(pane: string): KnownAgent | undefined {
    return this.known[pane];
  }

  /** The agent that last ran in a pane and its conversation: read when Herdr no longer reports an agent there. */
  lastAgent(pane: string): LastAgent | undefined {
    return this.last[this.canonId(pane)];
  }

  /** Remember the agent in a pane and its conversation, so the chat view still shows it after the agent exits. */
  rememberLastAgent(pane: string, agent: string, path?: string, how: { name?: string; args?: string[]; cwd?: string; sessionId?: string } = {}) {
    const id = this.canonId(pane);
    const was = this.last[id];
    const previous = was?.agent === agent ? was : undefined;
    const next: LastAgent = {
      agent, path: path ?? previous?.path,
      sessionId: how.sessionId ?? (path && path !== previous?.path ? undefined : previous?.sessionId),
      name: how.name ?? previous?.name, args: how.args ?? previous?.args, cwd: how.cwd ?? previous?.cwd,
      exit: previous?.exit, at: previous?.at ?? this.now(),
    };
    if (JSON.stringify(was) === JSON.stringify(next)) return;
    this.last[id] = next;
    writeFileSync(this.lastFile, JSON.stringify(this.last, null, 2));
  }

  rememberTranscript(pane: HPane, source: ChatSource, sessionId?: string, args?: string[]) {
    const current = this.model.panes.find((item) => item.id === pane.id);
    if (!current || current.agent !== pane.agent || current.title !== pane.title || current.session?.value !== pane.session?.value) return false;
    this.rememberLastAgent(pane.id, source.agent, source.path, { name: pane.agentName, cwd: pane.cwd, sessionId, args });
    return true;
  }

  /** Remember how to start the agent in rec.pane again (sleep.ts calls it while the agent runs). */
  rememberAgent(rec: KnownAgent) {
    if (this.asleep[rec.pane]) return;
    this.rememberLastAgent(rec.pane, rec.agent, rec.session?.path ?? rec.source?.path, { name: rec.name, args: rec.args, cwd: rec.cwd, sessionId: rec.session?.id });
    const { source: _s, ...cmp } = rec;
    const was = this.known[rec.pane];
    if (was) {
      const { source: _w, at: _a, ...old } = was;
      const { at: _b, ...now } = cmp;
      if (JSON.stringify(old) === JSON.stringify(now) && Date.now() - Date.parse(was.at) < 30 * 60_000) return;
    }
    this.known[rec.pane] = rec;
    this.saveKnown();
  }

  private saveKnown() {
    writeFileSync(this.knownFile, JSON.stringify(this.known, null, 2));
  }

  async shellPid(pane: string) {
    const r = this.route(pane);
    return r.backend.shellPid(r.raw);
  }

  /**
   * Panes with a remembered agent that is not running there now: a new shell (Herdr restarted and made the pane
   * again) → the agent is shown stopped and resumes on a message; the same shell → it was exited, forgotten. Each
   * pane is looked at once a minute at most; a gone pane is forgotten.
   */
  private checkRestored(machine: string, panes: HPane[], p: (id: string) => string) {
    const here = Object.keys(this.known).filter((id) => splitId(id).machine === machine);
    if (!here.length || this.restoring) return;
    const live = new Map(panes.map((x) => [p(x.id), x]));
    let dropped = false;
    const todo: HPane[] = [];
    for (const id of here) {
      const x = live.get(id);
      if (!x) {
        delete this.known[id];
        dropped = true;
      } else if (!x.agent && !this.asleep[id] && !this.wakeOps.has(id) && Date.now() - (this.restoreChecked.get(id) ?? 0) > 60_000) todo.push(x);
    }
    if (dropped) this.saveKnown();
    if (!todo.length) return;
    this.restoring = true;
    void (async () => {
      let changed = false;
      try {
        for (const x of todo) {
          const id = p(x.id);
          const rec = this.known[id];
          if (!rec) continue;
          this.restoreChecked.set(id, Date.now());
          const shell = await this.shellPid(id).catch(() => undefined);
          if (shell === undefined) continue; // not known now: looked at again later
          delete this.known[id];
          changed = true;
          if (shell === rec.shellPid || !sameDir(x.cwd, rec.paneCwd)) continue; // exited by hand, or another pane now
          const { shellPid: _s, agentPid: _a, paneCwd: _c, at: _t, ...sleep } = rec;
          const busy = sleep.status === "working" || sleep.status === "blocked" || sleep.status === "background";
          this.asleep[id] = { ...sleep, status: busy ? "idle" : sleep.status, since: new Date().toISOString(), reason: busy ? "Herdr restarted during its turn" : "Herdr restarted" };
        }
      } finally {
        this.restoring = false;
        if (changed) {
          this.saveKnown();
          this.saveAsleep();
          this.changed(machine);
          void this.refresh();
        }
      }
    })();
  }

  private saveAsleep() {
    writeFileSync(this.asleepFile, JSON.stringify(this.asleep, null, 2));
  }

  /**
   * A stopped agent's pane shows it as it was: the same agent, name and status (so teams, Needs you and the chat
   * view see no change), and `asleep`. Forgotten when its pane is gone or another agent runs in it.
   */
  private overlayAsleep(machine: string, panes: HPane[], p: (id: string) => string): HPane[] {
    const here = Object.values(this.asleep).filter((r) => splitId(r.pane).machine === machine);
    if (!here.length) return panes;
    let dropped = false;
    const out = panes.map((x) => {
      const rec = this.asleep[p(x.id)];
      if (!rec) return x;
      // an agent runs there again: started by hand (or by wake). Herdr goes on reporting the agent for a few seconds
      // after it exits, so the same one right after the stop is that, not a new start.
      const lag = x.agent === rec.agent && Date.now() - Date.parse(rec.since) < 30_000;
      if (x.agent && !rec.stopping && !lag) {
        if (this.wakeOps.has(rec.pane)) return x; // being started again
        delete this.asleep[rec.pane];
        dropped = true;
        return x;
      }
      return { ...x, agent: rec.agent, agentName: rec.name ?? x.agentName, agentStatus: rec.status, cwd: rec.cwd, session: rec.herdrSession ?? x.session, asleep: rec.since };
    });
    for (const r of here)
      if (!panes.some((x) => p(x.id) === r.pane)) {
        delete this.asleep[r.pane];
        dropped = true;
      }
    if (dropped) this.saveAsleep();
    return out;
  }

  /**
   * A fresh pane takes over a stopped agent (an archived agent restored, archive.ts): shown as that agent, asleep,
   * and started on its conversation by wake() or by the first message to it.
   */
  async adoptAsleep(rec: SleepRecord) {
    // a pane made a moment ago (by a team, straight in its backend) is not in the model yet
    if (!this.model.panes.some((p) => p.id === rec.pane)) await this.changed(splitId(rec.pane).machine);
    this.pane(rec.pane);
    this.asleep[rec.pane] = { ...rec };
    this.saveAsleep();
    await this.changed(splitId(rec.pane).machine);
  }

  private async forgetAsleep(pane: string) {
    if (!this.asleep[pane]) return;
    delete this.asleep[pane];
    this.saveAsleep();
    this.changed(splitId(pane).machine);
    await this.refresh();
  }

  /** Run a shell command on a machine (this Mac, or a connected remote one): its output. */
  async machineExec(machine: string, cmd: string): Promise<string> {
    const m = this.machines.get(this.primaryOf(machine));
    if (!m) throw new AfError("unknown_machine", `no machine ${machine}`, 404);
    if (m.meta.local) {
      const proc = Bun.spawn(["sh", "-c", cmd], { stdout: "pipe", stderr: "ignore" });
      return await new Response(proc.stdout).text();
    }
    const remote = this.io(m).remote;
    if (!remote) throw new AfError("machine_offline", `${m.meta.label} is not connected`, 503);
    return (await remote.exec(cmd)).out.toString();
  }

  private async alive(machine: string, pid: number) {
    if (machine === "local") {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
      }
    }
    return (await this.machineExec(machine, `kill -0 ${pid} 2>/dev/null && echo alive`).catch(() => "alive")).includes("alive");
  }

  private async gone(machine: string, pid: number, ms: number) {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      if (!(await this.alive(machine, pid))) return true;
      await Bun.sleep(200);
    }
    return !(await this.alive(machine, pid));
  }

  /**
   * Stop the agent (process `pid`) in rec.pane and remember how to start it again: Ctrl+C (twice, while it is still
   * there: claude and gemini quit on the second, codex on one or two), then SIGTERM. Never Ctrl+D, which codex and
   * omp quit on: when the agent has quit already, a key goes to the pane's shell, and Ctrl+D ends the shell, which
   * closes the pane (seen live with two codex panes). Ctrl+C there does nothing. The pane shows the agent as before
   * from the start, so nothing sees it exit.
   */
  /** End the agent's process: Ctrl+C (twice: claude asks for a second one), then TERM. Only Ctrl+C: a Ctrl+D that
   * reached the shell after the agent quit would end the shell and close the pane. */
  private async endProcess(pane: string, pid: number, agent: string) {
    const machine = splitId(pane).machine;
    const r = this.route(pane);
    for (let i = 0; i < 2; i++) {
      if (!(await this.alive(machine, pid))) break;
      await r.backend.sendKeys(r.raw, ["ctrl+c"]);
      if (await this.gone(machine, pid, i === 0 ? 500 : 4000)) break;
    }
    if (!(await this.gone(machine, pid, 200))) {
      await this.machineExec(machine, `kill -TERM ${pid}`).catch(() => {});
      if (!(await this.gone(machine, pid, 5000))) throw new AfError("stop_failed", `${agent} did not exit`);
    }
  }

  /**
   * Replace the agent in `pane` (its process `pid`) with a new conversation of the same agent, started in the same
   * shell: `bin args` in `cwd` (handoff.ts). Waits until its input box is up (or it asks something).
   */
  async replaceAgent(pane: string, pid: number, start: { agent: string; bin: string; args: string[]; cwd: string; session?: string }) {
    if (this.sleepOps.has(pane) || this.wakeOps.has(pane) || this.asleep[pane]) throw new AfError("busy", "this agent is being stopped or started", 409);
    const r = this.route(pane);
    await this.endProcess(pane, pid, start.agent);
    if (start.session) this.rememberSession(pane, start.session);
    await r.backend.runInPane(r.raw, `cd ${sq(start.cwd)} && ${[start.bin, ...start.args].map(sq).join(" ")}`);
    await Bun.sleep(1500);
    for (const end = Date.now() + 90_000; Date.now() < end; await Bun.sleep(300)) {
      const screen = await r.backend.readScreen(r.raw, true).catch(() => "");
      if (inputText(start.agent, screen) !== undefined || parseMenu(screen, start.agent) || screenOverlay(screen, start.agent)?.hint) break;
    }
    this.changed(r.m.meta.id);
    await this.refresh();
  }

  async putToSleep(rec: SleepRecord, pid: number) {
    const pane = rec.pane;
    if (this.sleepOps.has(pane) || this.wakeOps.has(pane)) throw new AfError("busy", "this agent is being stopped or started", 409);
    const machine = splitId(pane).machine;
    const op = (async () => {
      const r = this.route(pane);
      this.asleep[pane] = { ...rec, stopping: true };
      this.saveAsleep();
      try {
        await this.endProcess(pane, pid, rec.agent);
      } catch (e) {
        delete this.asleep[pane];
        this.saveAsleep();
        throw e;
      }
      delete this.asleep[pane]!.stopping;
      this.saveAsleep();
      this.changed(machine);
    })();
    this.sleepOps.set(pane, op);
    try {
      await op;
    } finally {
      this.sleepOps.delete(pane);
    }
    await this.refresh();
  }

  /**
   * Start a stopped agent again on its conversation, in its pane, with the flags it had; waits until its input box
   * is up (or it asks something, like a folder-trust question: the user answers that). False if it was not stopped.
   */
  async wake(pane: string): Promise<boolean> {
    await this.sleepOps.get(pane)?.catch(() => {});
    const rec = this.asleep[pane];
    // not stopped by agent-flow but exited by hand: its pane is a shell, its conversation is remembered
    if (!rec) return this.resumeExited(pane);
    let op = this.wakeOps.get(pane);
    if (!op) {
      op = (async () => {
        const r = this.route(pane);
        let args = resumeArgs(rec.agent, rec.args, rec.session);
        if (!args) throw new AfError("cannot_resume", `cannot tell how to resume ${rec.agent}`);
        // files it was started with that are gone now (after a reboot: what was under /tmp) are left out; on an SSH
        // machine, looked for there
        const named = dropMissingFiles(rec.agent, args, () => false).dropped;
        let there = new Set<string>();
        if (!r.local && named.length) {
          const out = await this.machineExec(r.m.meta.id, named.map((f) => `[ -e ${sq(f)} ] && printf '%s\\n' ${sq(f)}`).join("; ") + "; true").catch(() => undefined);
          there = out === undefined ? new Set(named) : new Set(out.split("\n").filter(Boolean));
        }
        const d = dropMissingFiles(rec.agent, args, r.local ? existsSync : (f) => there.has(f));
        args = d.args;
        if (d.dropped.length) this.opts.notify?.("warn", `wake:${pane}`, `${rec.agent} in ${pane} resumed without ${d.dropped.join(", ")} (gone)`);
        if (rec.name) {
          // a named agent (a team member) comes back under its name, as Herdr started it
          let res = await r.backend.startAgent(rec.name, rec.agent as AgentKind, r.raw, args);
          for (let i = 0; i < 12 && !res.ok && /busy/.test(res.code); i++) {
            await Bun.sleep(500);
            res = await r.backend.startAgent(rec.name, rec.agent as AgentKind, r.raw, args);
          }
          if (!res.ok && res.code !== "agent_not_ready") throw new AfError("resume_failed", `${rec.agent} did not start again (${res.code}: ${res.message})`);
        } else {
          await r.backend.runInPane(r.raw, `cd ${sq(rec.cwd)} && ${[rec.bin, ...args].map(sq).join(" ")}`);
          await this.awaitAgentReady(pane, rec.agent);
        }
        delete this.asleep[pane];
        this.saveAsleep();
        this.changed(r.m.meta.id);
      })().finally(() => this.wakeOps.delete(pane));
      this.wakeOps.set(pane, op);
    }
    await op;
    await this.refresh();
    return true;
  }

  /**
   * Start an agent that exited again in its pane, on the conversation it had (a message to it does this): codex
   * resumes its thread, or starts fresh when that is gone. False if the pane has a live agent, or nothing about it
   * was remembered while it ran.
   */
  private async resumeExited(pane: string): Promise<boolean> {
    const id = this.canonId(pane);
    const rec = this.last[id];
    const p = this.model.panes.find((x) => x.id === id);
    if (!rec || p?.agent) return false;
    let op = this.wakeOps.get(pane);
    if (!op) {
      op = (async () => {
        const r = this.route(pane);
        const kind = AGENT_KINDS.find((k) => k === rec.agent);
        const session = sessionOf(rec.agent, rec.path && kind ? { agent: kind, path: rec.path, how: "session" } : undefined, undefined);
        // on its conversation; a fresh one when that is not on disk any more (keptOptions: its flags without resume)
        const args = resumeArgs(rec.agent, rec.args ?? [], { ...session, id: rec.sessionId ?? session?.id }) ?? keptOptions(rec.agent, rec.args ?? []);
        if (rec.name) {
          // a named agent (a team member) comes back under its name, as Herdr started it
          let res = await r.backend.startAgent(rec.name, rec.agent as AgentKind, r.raw, args);
          for (let i = 0; i < 12 && !res.ok && /busy/.test(res.code); i++) {
            await Bun.sleep(500);
            res = await r.backend.startAgent(rec.name, rec.agent as AgentKind, r.raw, args);
          }
          if (!res.ok && res.code !== "agent_not_ready") throw new AfError("resume_failed", `${rec.agent} did not start again (${res.code}: ${res.message})`);
        } else {
          await r.backend.runInPane(r.raw, `cd ${sq(rec.cwd ?? p?.cwd ?? "~")} && ${[adapterOf(rec.agent)?.bin ?? rec.agent, ...args].map(sq).join(" ")}`);
          await this.awaitAgentReady(pane, rec.agent);
        }
        this.changed(r.m.meta.id);
      })().finally(() => this.wakeOps.delete(pane));
      this.wakeOps.set(pane, op);
    }
    await op;
    await this.refresh();
    return true;
  }

  /** Wait until the agent's input box is drawn again (or it asks something, like a folder-trust question). */
  private async awaitAgentReady(pane: string, agent: string) {
    const r = this.route(pane);
    await Bun.sleep(1500);
    for (const end = Date.now() + 90_000; Date.now() < end; await Bun.sleep(300)) {
      const screen = await r.backend.readScreen(r.raw, true).catch(() => "");
      if (inputText(agent, screen) !== undefined || parseMenu(screen, agent) || screenOverlay(screen, agent)?.hint) return;
    }
  }

  processes(pane: string) {
    const r = this.route(pane);
    return r.backend.processes(r.raw);
  }

  processArgv(pane: string) {
    const r = this.route(pane);
    return r.backend.processArgv(r.raw);
  }

  remoteOf(pane: string): RemoteLike | undefined {
    const { machine } = splitId(pane);
    if (machine === "local") return undefined;
    const m = this.machines.get(this.primaryOf(machine));
    return m ? this.io(m).remote : undefined;
  }

  /** Show a file, directory, or URL: in an existing viewer pane, in a new split, or in a new tab, on the pane's machine. */
  async show(req: ShowRequest, by: string): Promise<ViewRec> {
    // the target's machine: the pane it opens in, next to, or the workspace's (a remote agent's file shows in a pane
    // on that machine: the web UI reads it over SSH, and the pane's plain view in the Herdr TUI reads it there)
    const refs = [req.in, req.of ?? req.pane, req.tabIn].filter((x): x is string => !!x);
    const machine = req.machine ?? (refs[0] ? splitId(refs[0]).machine : "local");
    for (const ref of refs)
      if (splitId(ref).machine !== machine) throw new AfError("other_machine", `${ref} is not on ${machine}: a file shows in a pane on its own machine`);
    if (machine !== "local") return this.showRemote(req, machine, by);
    const target = req.target;
    if (!isUrl(target) && !existsSync(target)) throw new AfError("not_found", `${target} does not exist`);
    if (req.in) {
      this.pane(req.in);
      if (!this.views[req.in]) throw new AfError("not_a_viewer", `pane ${req.in} is not a viewer pane; use --split to open a new one next to it`);
      return this.register(req.in, target, by);
    }
    const cwd = isUrl(target) ? undefined : statSync(target).isDirectory() ? target : dirname(target);
    let paneId: string;
    if (req.tabIn) paneId = (await this.newTab(req.tabIn, cwd)).paneId;
    else {
      const base = req.of ?? req.pane;
      if (!base) throw new AfError("no_pane", "say where to show it: --in <viewer pane>, --of <pane> (split it), or --tab <workspace>");
      paneId = (await this.split(base, req.split ?? "right", { cwd })).paneId;
    }
    const rec = this.register(paneId, target, by);
    await this.opts.backend.runInPane(paneId, "exec af viewer");
    await this.opts.backend.renamePane(paneId, `≡ ${isUrl(target) ? target.replace(/^https?:\/\//, "").slice(0, 40) : basename(target)}`);
    await this.changed();
    return rec;
  }

  /** A file or folder on a remote machine, in a viewer pane there (see show). */
  private async showRemote(req: ShowRequest, machine: string, by: string): Promise<ViewRec> {
    const fs = this.remoteFiles(machine);
    // a web page: shown by the web UI; the pane there only says so
    const st = isUrl(req.target) ? { path: req.target, dir: false } : await remoteStat(fs.exec, req.target, fs.home);
    if (req.in) {
      this.pane(req.in);
      if (!this.views[req.in]) throw new AfError("not_a_viewer", `pane ${req.in} is not a viewer pane; use --split to open a new one next to it`);
      return this.register(req.in, st.path, by, machine);
    }
    const cwd = isUrl(st.path) ? undefined : st.dir ? st.path : dirname(st.path);
    let paneId: string;
    if (req.tabIn) paneId = (await this.newTab(req.tabIn, cwd)).paneId;
    else {
      const base = req.of ?? req.pane;
      if (!base) throw new AfError("no_pane", "say where to show it: in a viewer pane, next to a pane, or in a new tab");
      paneId = (await this.split(base, req.split ?? "right", { cwd })).paneId;
    }
    const rec = this.register(paneId, st.path, by, machine);
    const r = this.route(paneId);
    // its plain view for the Herdr TUI, drawn there (bash; without it the pane stays a shell)
    await this.remoteViewer(machine).catch(() => {});
    await r.backend.runInPane(r.raw, `command -v bash >/dev/null 2>&1 && AF_SOCK="$HOME/.agent-flow/af.sock" exec bash "$HOME/.agent-flow/bin/af-viewer" ${sq(st.path)}`);
    await r.backend.renamePane(r.raw, `≡ ${isUrl(st.path) ? st.path.replace(/^https?:\/\//, "").slice(0, 40) : basename(st.path)}`).catch(() => {});
    await this.changed(machine);
    return rec;
  }

  private viewerOn = new Set<string>();
  /** The viewer script (packages/cli/src/viewer.sh) at ~/.agent-flow/bin/af-viewer on a remote machine, once per run. */
  private async remoteViewer(machine: string) {
    if (this.viewerOn.has(machine)) return;
    const fs = this.remoteFiles(machine);
    const script = readFileSync(join(import.meta.dir, "../../cli/src/viewer.sh"));
    const r = await fs.exec(`mkdir -p "$HOME/.agent-flow/bin" && cat > "$HOME/.agent-flow/bin/af-viewer" && chmod 755 "$HOME/.agent-flow/bin/af-viewer"`, { stdin: new Uint8Array(script) });
    if (r.code !== 0) throw new Error(r.err);
    this.viewerOn.add(machine);
  }

  /** A connected remote machine's files: run a command there, and its home folder. */
  remoteFiles(machine: string): { exec: Exec; home?: string; label: string } {
    const m = this.machines.get(this.primaryOf(machine));
    if (!m) throw new AfError("unknown_machine", `no machine ${machine}`, 404);
    if (m.meta.local) throw new AfError("local", `${machine} is this Mac`);
    const remote = this.io(m).remote;
    if (!remote || remote.state !== "online") throw new AfError("machine_offline", `${m.meta.label} is not connected`, 503);
    return { exec: (cmd, opts) => remote.exec(cmd, opts), home: remote.home, label: m.meta.label };
  }

  register(paneId: string, target: string, by: string, machine?: string): ViewRec {
    const rec: ViewRec = { paneId, target, by, at: this.now(), ...(machine && machine !== "local" ? { machine } : {}) };
    this.views[paneId] = rec;
    this.saveViews();
    this.publish(true);
    return rec;
  }

  rememberSession(paneId: string, id: string, path?: string, agent?: AgentKind) {
    this.sessions[this.canonId(paneId)] = { id, path, agent };
    writeFileSync(join(this.opts.home, "sessions.json"), JSON.stringify(this.sessions, null, 2));
  }

  view(paneId: string): ViewRec | undefined {
    return this.views[paneId];
  }

  /** Agent name (in a run) or pane id -> pane id. */
  resolvePane(ref: string, agentPanes: Record<string, string | undefined>) {
    if (this.model.panes.some((p) => p.id === ref)) return ref;
    const byRun = agentPanes[ref];
    if (byRun) return byRun;
    const byName = this.model.panes.find((p) => p.agentName === ref);
    if (byName) return byName.id;
    throw new AfError("unknown_pane", `no pane or agent named ${ref}. Run af ls to see panes.`, 404);
  }
}
