// Archived agents: sessions that are not needed now, put away so a workspace shows only what is active.
//
//   active    its process runs, its pane is there
//   asleep    its process stopped, its pane kept (sleep.ts)
//   archived  its process stopped, its pane closed; this file keeps what starts it again
//
// An archive record is a sleep record (the agent, the flags it was started with, its folder, its conversation) plus
// where it was (machine, workspace) and whose it is (team, member). The conversation stays readable while archived
// (access.ts resolves "archive:<id>"). Restoring opens a new tab in its workspace (made again when it is closed), hands
// the record to that pane as a stopped agent, and starts it; work given to an archived team member restores it first
// (teams.ts) and its agent starts when the work is typed in.
//
// By itself, only sessions started for a task or a team are archived: nothing left to do (Teams.keepReason), not
// talked with by the user, idle for `minutes` (settings.json "archive"). Worktrees and branches are never touched.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AGENT_KINDS, ARCHIVE_PREFIX, type ArchivedAgent, type ChatSource } from "@af/core";
import { adapterOf } from "./agents-kit/index.ts";
import { keptOptions, resumeArgs, sessionOf } from "./agent-session.ts";
import { AfError } from "./errors.ts";
import type { SleepRecord, Sleeper } from "./sleep.ts";
import { type RouteHandler, optional } from "./routes.ts";
import type { Teams, Who } from "./teams.ts";
import type { Workspaces } from "./workspaces.ts";

export interface ArchiveRecord extends ArchivedAgent {
  /** The pane it was in (gone now). */
  pane: string;
  /** How to start it again: the sleep record it had (or would have had) in that pane. */
  sleep: SleepRecord;
}

export interface ArchiveSettings {
  /** Archive finished task and team sessions by itself. */
  enabled: boolean;
  /** ... once they have been idle this long. */
  minutes: number;
}

const DEFAULTS: ArchiveSettings = { enabled: true, minutes: 30 };

type SleeperLike = Pick<Sleeper, "sleepPane">;
type TeamsLike = Pick<Teams, "memberAt" | "archiveBlock" | "markArchived" | "unmarkArchived" | "placeArchived" | "memberRestored" | "idleMembers">;

export class Archive {
  private records: Record<string, ArchiveRecord> = {};
  private file: string;
  private settingsFile: string;
  settings: ArchiveSettings = { ...DEFAULTS };
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private ops = new Map<string, Promise<{ paneId: string; tabId: string }>>();
  /** Tries that failed, and when: not tried again for half an hour. */
  private failed = new Map<string, number>();
  private started = Date.now();

  constructor(
    private w: Workspaces,
    private teams: TeamsLike,
    private sleeper: SleeperLike,
    home: string,
    private now: () => number = Date.now,
  ) {
    this.file = join(home, "archive.json");
    this.settingsFile = join(home, "settings.json");
    try {
      if (existsSync(this.file)) this.records = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {}
    try {
      const s = existsSync(this.settingsFile) ? JSON.parse(readFileSync(this.settingsFile, "utf8")).archive : undefined;
      if (s) this.settings = { enabled: s.enabled !== false, minutes: Number(s.minutes) > 0 ? Number(s.minutes) : DEFAULTS.minutes };
    } catch {}
  }

  start(everyMs = 60_000) {
    this.timer = setInterval(() => void this.tick().catch(() => {}), everyMs);
  }

  stop() {
    clearInterval(this.timer);
  }

  onChange(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private save() {
    writeFileSync(this.file, JSON.stringify(this.records, null, 2));
    for (const l of this.listeners) l();
  }

  setSettings(s: Partial<ArchiveSettings>) {
    const next = { ...this.settings };
    if (typeof s.enabled === "boolean") next.enabled = s.enabled;
    if (Number.isFinite(s.minutes) && s.minutes! > 0) next.minutes = Math.min(60 * 24 * 30, Number(s.minutes));
    this.settings = next;
    let all: any = {};
    try {
      if (existsSync(this.settingsFile)) all = JSON.parse(readFileSync(this.settingsFile, "utf8"));
    } catch {}
    writeFileSync(this.settingsFile, JSON.stringify({ ...all, archive: next }, null, 2));
    return next;
  }

  /** What the UI and `af archived` show: newest first. */
  list(): ArchivedAgent[] {
    return Object.values(this.records)
      .map(({ pane: _p, sleep: _s, ...shown }) => shown)
      .sort((a, b) => b.at.localeCompare(a.at));
  }

  get(id: string): ArchiveRecord | undefined {
    return this.records[id.startsWith(ARCHIVE_PREFIX) ? id.slice(ARCHIVE_PREFIX.length) : id];
  }

  /** An archived agent by its id, its label or its member name (`af restore writer`); the newest when several match. */
  find(ref: string): ArchiveRecord | undefined {
    const direct = this.get(ref);
    if (direct) return direct;
    return Object.values(this.records)
      .filter((r) => r.member === ref || r.label === ref)
      .sort((a, b) => b.at.localeCompare(a.at))[0];
  }

  /** The conversation of an archived agent, and the machine its file is on. */
  source(id: string): { source?: ChatSource; machine: string } | undefined {
    const r = this.get(id);
    return r ? { source: r.sleep.source, machine: r.machine } : undefined;
  }

  private newId() {
    for (;;) {
      const id = `a${Math.random().toString(36).slice(2, 7)}`;
      if (!this.records[id]) return id;
    }
  }

  /**
   * Archive the agent in `pane`: stop it if it runs (it must be idle, with nothing typed and nothing running), keep
   * what starts it again, close its pane.
   */
  async archive(pane: string, reason = "by you"): Promise<ArchivedAgent> {
    const w = this.w;
    const p = w.model.panes.find((x) => x.id === w.canonId(pane));
    if (!p) throw new AfError("unknown_pane", `no pane ${pane}`, 404);
    if (w.view(p.id)) throw new AfError("not_agent", "this pane shows a file or a page: close it instead");
    const block = this.teams.archiveBlock(p.id);
    if (block) throw new AfError("keep", `not archived: ${block}`, 409);
    let sleep: SleepRecord;
    if (p.asleep && w.asleepRecord(p.id)) sleep = w.asleepRecord(p.id)!;
    else if (p.agent) sleep = await this.sleeper.sleepPane(p.id, `archived (${reason})`);
    else sleep = this.fromExited(p.id, p.cwd);
    const member = this.teams.memberAt(p.id);
    const ws = w.model.workspaces.find((x) => x.id === p.workspaceId);
    const id = this.newId();
    const rec: ArchiveRecord = {
      id,
      agent: sleep.agent,
      label: member?.member ?? (p.label || p.title || basename(sleep.cwd) || sleep.agent),
      title: member?.title,
      cwd: sleep.cwd,
      machine: p.machine,
      workspace: p.workspaceId,
      workspaceLabel: ws?.label ?? p.workspaceId,
      team: member?.team,
      member: member?.member,
      at: new Date(this.now()).toISOString(),
      reason,
      pane: p.id,
      sleep,
    };
    // recorded and marked first: a member whose pane closes is otherwise reported to its manager as exited
    this.records[id] = rec;
    this.save();
    if (member) this.teams.markArchived(member.team, member.member, id);
    try {
      await w.close(p.id);
    } catch (e) {
      delete this.records[id];
      this.save();
      if (member) this.teams.unmarkArchived(member.team, member.member);
      throw e;
    }
    const { pane: _p, sleep: _s, ...shown } = rec;
    return shown;
  }

  /** An agent that exited by itself (its pane is a shell): what agent-flow remembered of it while it ran. */
  private fromExited(pane: string, paneCwd: string): SleepRecord {
    const last = this.w.lastAgent(pane);
    if (!last) throw new AfError("no_agent", "no agent in this pane: close it instead");
    const kind = AGENT_KINDS.find((k) => k === last.agent);
    const source: ChatSource | undefined = last.path && kind ? { agent: kind, path: last.path, how: "session" } : undefined;
    const found = sessionOf(last.agent, source, undefined);
    const session = { ...found, id: last.sessionId ?? found?.id };
    const args = last.args ?? [];
    if (!kind || !resumeArgs(last.agent, args, session)) throw new AfError("cannot_resume", `not archived: ${last.agent}'s conversation is not known, so it could not be started again`, 409);
    return {
      pane,
      agent: last.agent,
      name: last.name,
      bin: adapterOf(last.agent)?.bin ?? last.agent,
      args: keptOptions(last.agent, args),
      cwd: last.cwd ?? paneCwd,
      status: "idle",
      session,
      source,
      since: new Date(this.now()).toISOString(),
      reason: "exited",
    };
  }

  /**
   * Bring an archived agent back: a new tab in its workspace (its team's place for a member; the workspace made again
   * when it is closed), the agent shown there as stopped, and started on its conversation. `start: false` leaves the
   * start to the first message typed into it (work given to a team member).
   */
  async restore(ref: string, opts: { start?: boolean } = {}): Promise<{ paneId: string; tabId: string }> {
    const rec = this.find(ref);
    if (!rec) throw new AfError("unknown_archive", `no archived agent ${ref}`, 404);
    let op = this.ops.get(rec.id);
    if (!op) {
      op = this.place(rec).finally(() => this.ops.delete(rec.id));
      this.ops.set(rec.id, op);
    }
    const place = await op;
    if (opts.start !== false) await this.w.wake(place.paneId);
    return place;
  }

  private async place(rec: ArchiveRecord) {
    const w = this.w;
    const machine = w.model.machines.find((m) => m.id === w.primaryOf(rec.machine));
    if (!machine || !(machine.local || machine.state === "online")) throw new AfError("machine_offline", `${rec.machine} is not connected: connect it, then restore ${rec.label}`, 503);
    if (machine.local && !existsSync(rec.cwd)) throw new AfError("bad_cwd", `${rec.label} worked in ${rec.cwd}, which does not exist any more`);
    let place = rec.team && rec.member ? await this.teams.placeArchived(rec.team, rec.member, rec.cwd) : undefined;
    if (!place) {
      const ws = w.model.workspaces.find((x) => x.id === rec.workspace) ?? w.model.workspaces.find((x) => x.machine === machine.id && x.label === rec.workspaceLabel);
      if (ws) place = await w.newTab(ws.id, rec.cwd);
      else {
        const made = await w.newWorkspace(rec.workspaceLabel, rec.cwd, machine.id);
        if (made.folderPane) await w.close(made.folderPane).catch(() => {});
        place = { paneId: made.paneId, tabId: made.tabId };
      }
    }
    await w.adoptAsleep({ ...rec.sleep, pane: place.paneId, since: new Date(this.now()).toISOString(), reason: `restored from the archive` });
    if (rec.team && rec.member) this.teams.memberRestored(rec.team, rec.member, place);
    delete this.records[rec.id];
    this.save();
    return place;
  }

  /** Forget an archived agent for good (its conversation file stays where its agent wrote it). */
  remove(ref: string) {
    const rec = this.find(ref);
    if (!rec) throw new AfError("unknown_archive", `no archived agent ${ref}`, 404);
    delete this.records[rec.id];
    this.save();
    return { removed: rec.id };
  }

  /** Archive the task and team sessions that are due. */
  async tick(): Promise<string[]> {
    if (!this.settings.enabled || this.running) return [];
    this.running = true;
    const done: string[] = [];
    try {
      const limit = this.settings.minutes * 60_000;
      for (const x of await this.teams.idleMembers()) {
        if (x.talked) continue; // a conversation the user keeps: theirs to archive
        const p = this.w.model.panes.find((q) => q.id === x.pane);
        if (!p) continue;
        // a status found at server start has no time: the server's start stands in
        const since = Date.parse(p.statusAt ?? "") || this.started;
        if (this.now() - since < limit) continue;
        const failedAt = this.failed.get(p.id);
        if (failedAt && this.now() - failedAt < 30 * 60_000) continue;
        try {
          await this.archive(p.id, `idle ${this.settings.minutes} min`);
          done.push(p.id);
        } catch {
          this.failed.set(p.id, this.now());
        }
      }
    } finally {
      this.running = false;
    }
    return done;
  }
}

/** The archive's routes (routes.ts): the UI's and the CLI's (af archive, af archived, af restore). */
export function archiveRoutes(archive: Archive, w: Workspaces, teams: Pick<Teams, "memberPanes" | "directTeamOf">): Record<string, RouteHandler> {
  // a member's name stands for its pane, for the session that started it
  const paneOf = (ref: string, who: Who) => w.resolvePane(ref, teams.memberPanes(who.kind === "member" || who.kind === "router" ? who.team : who.kind === "pane" ? teams.directTeamOf(who.pane)?.id : undefined));
  return {
    "GET /archive": () => ({ agents: archive.list(), settings: archive.settings }),
    "POST /archive": async ({ body, who }) => ({ ok: true, archived: await archive.archive(paneOf(String(body.pane ?? ""), who), optional(body.reason) ?? (who.kind === "user" ? "by you" : "by the session that started it")) }),
    "POST /archive/restore": async ({ body }) => ({ ok: true, ...(await archive.restore(String(body.ref ?? ""), { start: body.start !== false })) }),
    "POST /archive/remove": ({ body }) => ({ ok: true, ...archive.remove(String(body.ref ?? "")) }),
    "POST /archive-settings": ({ body }) => ({ settings: archive.setSettings(body ?? {}) }),
  };
}
