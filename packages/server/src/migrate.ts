// Moving sessions from Herdr to afd (dual-backend.ts shows both). Per Herdr workspace on this machine:
//   an idle agent      is stopped (sleep.ts: only when nothing is typed, nothing runs under it), gets a tab in an afd
//                      workspace of the same name, and is started there on its conversation
//   a stopped agent    (asleep) gets a tab there, still stopped: a message starts it
//   an exited agent    (its pane is a shell, its conversation remembered) likewise: its conversation shows, a message
//                      starts it again
//   a working agent, one that asks something, a shell, a viewer: left where it is (run it again later)
// What is kept by pane id (teams, queues, sessions, channels, documents) follows the session to its new pane. The
// Herdr workspace closes once nothing but idle shells and viewers is left in it. Which afd workspace stands for which
// Herdr one is kept in migrated.json, so a second run adds to the same workspace.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HPane } from "@af/core";
import type { Archive } from "./archive.ts";
import { isAfdId } from "./dual-backend.ts";
import { AfError } from "./errors.ts";
import { onlyShell } from "./idle.ts";
import type { RouteHandler } from "./routes.ts";
import type { SleepRecord, Sleeper } from "./sleep.ts";
import type { Teams } from "./teams.ts";
import type { Workspaces } from "./workspaces.ts";

export interface MigratedSession {
  pane: string;
  label: string;
  agent: string;
  /** move: stopped here, started there. show: was stopped or exited, shown there. skip: left, with why. */
  action: "move" | "show" | "skip" | "failed";
  why?: string;
  to?: string;
}

export interface MigratedWorkspace {
  workspace: string;
  label: string;
  to?: string;
  closed?: boolean;
  sessions: MigratedSession[];
}

export class Migration {
  private map: Record<string, string> = {};
  private file: string;
  private running = false;

  constructor(
    private w: Workspaces,
    private teams: Pick<Teams, "envForPane">,
    private sleeper: Pick<Sleeper, "sleepPane">,
    private archive: Pick<Archive, "fromExited">,
    home: string,
    private hidden: () => string | undefined = () => undefined,
  ) {
    this.file = join(home, "migrated.json");
    try {
      if (existsSync(this.file)) this.map = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {}
  }

  private sources(only?: string) {
    const m = this.w.model;
    return m.workspaces.filter((ws) => ws.machine === "local" && !isAfdId(ws.id) && ws.id !== this.hidden() && (!only || ws.id === only || ws.label === only));
  }

  private sessionsOf(ws: string) {
    const tabs = new Map(this.w.model.tabs.map((t) => [t.id, t]));
    return this.w.model.panes
      .filter((p) => p.workspaceId === ws && !this.w.view(p.id) && (p.agent || p.lastAgent))
      .sort((a, b) => (tabs.get(a.tabId)?.number ?? 0) - (tabs.get(b.tabId)?.number ?? 0));
  }

  private look(p: HPane): MigratedSession {
    const base = { pane: p.id, label: p.agentName ?? p.title ?? p.label ?? p.id, agent: p.agent ?? p.lastAgent ?? "" };
    if (p.asleep || !p.agent) return { ...base, action: "show" };
    if (p.agentStatus === "working" || p.background) return { ...base, action: "skip", why: "working" };
    if (p.agentStatus === "blocked" || p.asking) return { ...base, action: "skip", why: "waits for an answer" };
    return { ...base, action: "move" };
  }

  /** What a run would do. */
  plan(only?: string): MigratedWorkspace[] {
    if (!this.w.model.workspaces.some((x) => x.machine === "local") ) return [];
    return this.sources(only)
      .map((ws) => ({ workspace: ws.id, label: ws.label, to: this.map[ws.id], sessions: this.sessionsOf(ws.id).map((p) => this.look(p)) }))
      .filter((x) => x.sessions.length);
  }

  async run(only?: string, opts: { wake?: boolean } = {}): Promise<MigratedWorkspace[]> {
    if (this.running) throw new AfError("busy", "a migration is running", 409);
    this.running = true;
    try {
      const out: MigratedWorkspace[] = [];
      for (const ws of this.sources(only)) {
        const panes = this.sessionsOf(ws.id);
        if (!panes.length) continue;
        const res: MigratedWorkspace = { workspace: ws.id, label: ws.label, sessions: [] };
        out.push(res);
        for (const p of panes) {
          const s = this.look(p);
          res.sessions.push(s);
          if (s.action === "skip") continue;
          try {
            let rec: SleepRecord;
            if (p.asleep && this.w.asleepRecord(p.id)) rec = this.w.asleepRecord(p.id)!;
            else if (p.agent) rec = await this.sleeper.sleepPane(p.id, "moved to afd");
            else rec = this.archive.fromExited(p.id, p.cwd);
            // the afd workspace that stands for this one (made with its first session)
            let target = this.map[ws.id];
            if (target && !this.w.model.workspaces.some((x) => x.id === target)) target = undefined;
            const env = await this.teams.envForPane(p.id);
            const tabLabel = this.w.model.tabs.find((t) => t.id === p.tabId)?.label;
            let place: { paneId: string; tabId: string };
            if (!target) {
              const made = await this.w.newWorkspace(ws.label, rec.cwd, "local");
              if (!isAfdId(made.workspaceId)) throw new AfError("no_afd", "this server does not run afd (start it with AF_BACKEND=afd)");
              target = made.workspaceId;
              this.map[ws.id] = target;
              writeFileSync(this.file, JSON.stringify(this.map, null, 2));
              if (made.folderPane) await this.w.close(made.folderPane).catch(() => {});
              // its session gets a tab of its own (with the environment af needs); the workspace's first tab goes
              place = await this.w.newTab(target, rec.cwd, { label: tabLabel, env });
              await this.w.closeTab(made.tabId).catch(() => {});
            } else place = await this.w.newTab(target, rec.cwd, { label: tabLabel, env });
            res.to = target;
            await this.w.adoptAsleep({ ...rec, pane: place.paneId });
            this.w.movePanes({ [p.id]: place.paneId }, { [p.tabId]: place.tabId }, { [ws.id]: target });
            await this.w.close(p.id).catch(() => {});
            s.to = place.paneId;
            if (s.action === "move" && opts.wake !== false) await this.w.wake(place.paneId).catch((e) => (s.why = `it is there, not started: ${(e as Error).message}`));
          } catch (e) {
            s.action = "failed";
            s.why = (e as Error).message;
          }
        }
        // nothing but idle shells and viewers left: the Herdr workspace goes
        await this.w.refresh();
        const left = this.w.model.panes.filter((p) => p.workspaceId === ws.id);
        if (left.length && this.w.model.workspaces.some((x) => x.id === ws.id)) {
          const busy: HPane[] = [];
          for (const p of left) {
            if (this.w.view(p.id)) continue;
            if (p.agent || p.lastAgent || !onlyShell(await this.w.processes(p.id).catch(() => [{ argv: ["?"] }]))) busy.push(p);
          }
          if (!busy.length && res.sessions.some((x) => x.to)) {
            await this.w.closeWorkspace(ws.id).catch(() => {});
            res.closed = true;
          }
        } else if (!left.length) res.closed = true;
      }
      return out;
    } finally {
      this.running = false;
    }
  }
}

export function migrateRoutes(m: Migration): Record<string, RouteHandler> {
  return {
    "GET /migrate": ({ body }) => ({ workspaces: m.plan(body.workspace ? String(body.workspace) : undefined) }),
    "POST /migrate": async ({ body }) => ({ workspaces: await m.run(body.workspace ? String(body.workspace) : undefined, { wake: body.wake !== false }) }),
  };
}
