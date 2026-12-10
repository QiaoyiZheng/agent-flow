// Agents stopped and started again in their panes: what is remembered of a running agent, the stopped (asleep)
// ones shown as they were, stopping a process, waking it on its conversation, and what a restart of the terminal
// backend leaves behind. Functions of Workspaces (workspaces.ts), which keeps the state and calls them.

import { AGENT_KINDS } from "@af/core";
import { AfError } from "./errors.ts";
import { type AgentKind } from "@af/core";
import { type ChatSource } from "@af/core";
import { type HPane } from "@af/core";
import { type KnownAgent } from "./workspaces.ts";
import { type LastAgent } from "./workspaces.ts";
import { type SleepRecord } from "./sleep.ts";
import { adapterOf } from "./agents-kit/index.ts";
import { dropMissingFiles } from "./agent-session.ts";
import { existsSync } from "node:fs";
import { inputText } from "./controls.ts";
import { keptOptions } from "./agent-session.ts";
import { parseMenu } from "./menu.ts";
import { resumeArgs } from "./agent-session.ts";
import { sameDir } from "./workspaces.ts";
import { screenOverlay } from "./menu.ts";
import { sessionOf } from "./agent-session.ts";
import { splitId } from "@af/core";
import { sq } from "./remote.ts";
import { writeFileSync } from "node:fs";
import type { Workspaces } from "./workspaces.ts";

/** Remember the agent in a pane and its conversation, so the chat view still shows it after the agent exits. */
export function rememberLastAgent(w: Workspaces, pane: string, agent: string, path?: string, how: { name?: string; args?: string[]; cwd?: string; sessionId?: string } = {}) {
  const id = w.canonId(pane);
  const was = w.last[id];
  const previous = was?.agent === agent ? was : undefined;
  const next: LastAgent = {
    agent, path: path ?? previous?.path,
    sessionId: how.sessionId ?? (path && path !== previous?.path ? undefined : previous?.sessionId),
    name: how.name ?? previous?.name, args: how.args ?? previous?.args, cwd: how.cwd ?? previous?.cwd,
    exit: previous?.exit, at: previous?.at ?? w.now(),
  };
  if (JSON.stringify(was) === JSON.stringify(next)) return;
  w.last[id] = next;
  writeFileSync(w.lastFile, JSON.stringify(w.last, null, 2));
}

export function rememberTranscript(w: Workspaces, pane: HPane, source: ChatSource, sessionId?: string, args?: string[]) {
  const current = w.model.panes.find((item) => item.id === pane.id);
  if (!current || current.agent !== pane.agent || current.title !== pane.title || current.session?.value !== pane.session?.value) return false;
  w.rememberLastAgent(pane.id, source.agent, source.path, { name: pane.agentName, cwd: pane.cwd, sessionId, args });
  return true;
}

/** Remember how to start the agent in rec.pane again (sleep.ts calls it while the agent runs). */
export function rememberAgent(w: Workspaces, rec: KnownAgent) {
  if (w.asleep[rec.pane]) return;
  w.rememberLastAgent(rec.pane, rec.agent, rec.session?.path ?? rec.source?.path, { name: rec.name, args: rec.args, cwd: rec.cwd, sessionId: rec.session?.id });
  const { source: _s, ...cmp } = rec;
  const was = w.known[rec.pane];
  if (was) {
    const { source: _w, at: _a, ...old } = was;
    const { at: _b, ...now } = cmp;
    if (JSON.stringify(old) === JSON.stringify(now) && Date.now() - Date.parse(was.at) < 30 * 60_000) return;
  }
  w.known[rec.pane] = rec;
  w.saveKnown();
}

/**
 * Panes with a remembered agent that is not running there now: a new shell (Herdr restarted and made the pane
 * again) → the agent is shown stopped and resumes on a message; the same shell → it was exited, forgotten. Each
 * pane is looked at once a minute at most; a gone pane is forgotten.
 */
export function checkRestored(w: Workspaces, machine: string, panes: HPane[], p: (id: string) => string) {
  const here = Object.keys(w.known).filter((id) => splitId(id).machine === machine);
  if (!here.length || w.restoring) return;
  const live = new Map(panes.map((x) => [p(x.id), x]));
  let dropped = false;
  const todo: HPane[] = [];
  for (const id of here) {
    const x = live.get(id);
    if (!x) {
      delete w.known[id];
      dropped = true;
    } else if (!x.agent && !w.asleep[id] && !w.wakeOps.has(id) && Date.now() - (w.restoreChecked.get(id) ?? 0) > 60_000) todo.push(x);
  }
  if (dropped) w.saveKnown();
  if (!todo.length) return;
  w.restoring = true;
  void (async () => {
    let changed = false;
    try {
      for (const x of todo) {
        const id = p(x.id);
        const rec = w.known[id];
        if (!rec) continue;
        w.restoreChecked.set(id, Date.now());
        const shell = await w.shellPid(id).catch(() => undefined);
        if (shell === undefined) continue; // not known now: looked at again later
        delete w.known[id];
        changed = true;
        if (shell === rec.shellPid || !sameDir(x.cwd, rec.paneCwd)) continue; // exited by hand, or another pane now
        const { shellPid: _s, agentPid: _a, paneCwd: _c, at: _t, ...sleep } = rec;
        const busy = sleep.status === "working" || sleep.status === "blocked" || sleep.status === "background";
        w.asleep[id] = { ...sleep, status: busy ? "idle" : sleep.status, since: new Date().toISOString(), reason: busy ? "Herdr restarted during its turn" : "Herdr restarted" };
      }
    } finally {
      w.restoring = false;
      if (changed) {
        w.saveKnown();
        w.saveAsleep();
        w.changed(machine);
        void w.refresh();
      }
    }
  })();
}

/**
 * A stopped agent's pane shows it as it was: the same agent, name and status (so teams, Needs you and the chat
 * view see no change), and `asleep`. Forgotten when its pane is gone or another agent runs in it.
 */
export function overlayAsleep(w: Workspaces, machine: string, panes: HPane[], p: (id: string) => string): HPane[] {
  const here = Object.values(w.asleep).filter((r) => splitId(r.pane).machine === machine);
  if (!here.length) return panes;
  let dropped = false;
  const out = panes.map((x) => {
    const rec = w.asleep[p(x.id)];
    if (!rec) return x;
    // an agent runs there again: started by hand (or by wake). Herdr goes on reporting the agent for a few seconds
    // after it exits, so the same one right after the stop is that, not a new start.
    const lag = x.agent === rec.agent && Date.now() - Date.parse(rec.since) < 30_000;
    if (x.agent && !rec.stopping && !lag) {
      if (w.wakeOps.has(rec.pane)) return x; // being started again
      delete w.asleep[rec.pane];
      dropped = true;
      return x;
    }
    return { ...x, agent: rec.agent, agentName: rec.name ?? x.agentName, agentStatus: rec.status, cwd: rec.cwd, session: rec.herdrSession ?? x.session, asleep: rec.since };
  });
  for (const r of here)
    if (!panes.some((x) => p(x.id) === r.pane)) {
      delete w.asleep[r.pane];
      dropped = true;
    }
  if (dropped) w.saveAsleep();
  return out;
}

/**
 * A fresh pane takes over a stopped agent (an archived agent restored, archive.ts): shown as that agent, asleep,
 * and started on its conversation by wake() or by the first message to it.
 */
export async function adoptAsleep(w: Workspaces, rec: SleepRecord) {
  // a pane made a moment ago (by a team, straight in its backend) is not in the model yet
  if (!w.model.panes.some((p) => p.id === rec.pane)) await w.changed(splitId(rec.pane).machine);
  w.pane(rec.pane);
  w.asleep[rec.pane] = { ...rec };
  w.saveAsleep();
  await w.changed(splitId(rec.pane).machine);
}

export async function forgetAsleep(w: Workspaces, pane: string) {
  if (!w.asleep[pane]) return;
  delete w.asleep[pane];
  w.saveAsleep();
  w.changed(splitId(pane).machine);
  await w.refresh();
}

export async function alive(w: Workspaces, machine: string, pid: number) {
  if (machine === "local") {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  }
  return (await w.machineExec(machine, `kill -0 ${pid} 2>/dev/null && echo alive`).catch(() => "alive")).includes("alive");
}

export async function gone(w: Workspaces, machine: string, pid: number, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (!(await w.alive(machine, pid))) return true;
    await Bun.sleep(200);
  }
  return !(await w.alive(machine, pid));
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
export async function endProcess(w: Workspaces, pane: string, pid: number, agent: string) {
  const machine = splitId(pane).machine;
  const r = w.route(pane);
  for (let i = 0; i < 2; i++) {
    if (!(await w.alive(machine, pid))) break;
    await r.backend.sendKeys(r.raw, ["ctrl+c"]);
    if (await w.gone(machine, pid, i === 0 ? 500 : 4000)) break;
  }
  if (!(await w.gone(machine, pid, 200))) {
    await w.machineExec(machine, `kill -TERM ${pid}`).catch(() => {});
    if (!(await w.gone(machine, pid, 5000))) throw new AfError("stop_failed", `${agent} did not exit`);
  }
}

/**
 * Replace the agent in `pane` (its process `pid`) with a new conversation of the same agent, started in the same
 * shell: `bin args` in `cwd` (handoff.ts). Waits until its input box is up (or it asks something).
 */
export async function replaceAgent(w: Workspaces, pane: string, pid: number, start: { agent: string; bin: string; args: string[]; cwd: string; session?: string }) {
  if (w.sleepOps.has(pane) || w.wakeOps.has(pane) || w.asleep[pane]) throw new AfError("busy", "this agent is being stopped or started", 409);
  const r = w.route(pane);
  await w.endProcess(pane, pid, start.agent);
  if (start.session) w.rememberSession(pane, start.session);
  await r.backend.runInPane(r.raw, `cd ${sq(start.cwd)} && ${[start.bin, ...start.args].map(sq).join(" ")}`);
  await Bun.sleep(1500);
  for (const end = Date.now() + 90_000; Date.now() < end; await Bun.sleep(300)) {
    const screen = await r.backend.readScreen(r.raw, true).catch(() => "");
    if (inputText(start.agent, screen) !== undefined || parseMenu(screen, start.agent) || screenOverlay(screen, start.agent)?.hint) break;
  }
  w.changed(r.m.meta.id);
  await w.refresh();
}

export async function putToSleep(w: Workspaces, rec: SleepRecord, pid: number) {
  const pane = rec.pane;
  if (w.sleepOps.has(pane) || w.wakeOps.has(pane)) throw new AfError("busy", "this agent is being stopped or started", 409);
  const machine = splitId(pane).machine;
  const op = (async () => {
    const r = w.route(pane);
    w.asleep[pane] = { ...rec, stopping: true };
    w.saveAsleep();
    try {
      await w.endProcess(pane, pid, rec.agent);
    } catch (e) {
      delete w.asleep[pane];
      w.saveAsleep();
      throw e;
    }
    delete w.asleep[pane]!.stopping;
    w.saveAsleep();
    w.changed(machine);
  })();
  w.sleepOps.set(pane, op);
  try {
    await op;
  } finally {
    w.sleepOps.delete(pane);
  }
  await w.refresh();
}

/**
 * Start a stopped agent again on its conversation, in its pane, with the flags it had; waits until its input box
 * is up (or it asks something, like a folder-trust question: the user answers that). False if it was not stopped.
 */
export async function wake(w: Workspaces, pane: string): Promise<boolean> {
  await w.sleepOps.get(pane)?.catch(() => {});
  const rec = w.asleep[pane];
  // not stopped by agent-flow but exited by hand: its pane is a shell, its conversation is remembered
  if (!rec) return w.resumeExited(pane);
  let op = w.wakeOps.get(pane);
  if (!op) {
    op = (async () => {
      const r = w.route(pane);
      let args = resumeArgs(rec.agent, rec.args, rec.session);
      if (!args) throw new AfError("cannot_resume", `cannot tell how to resume ${rec.agent}`);
      // files it was started with that are gone now (after a reboot: what was under /tmp) are left out; on an SSH
      // machine, looked for there
      const named = dropMissingFiles(rec.agent, args, () => false).dropped;
      let there = new Set<string>();
      if (!r.local && named.length) {
        const out = await w.machineExec(r.m.meta.id, named.map((f) => `[ -e ${sq(f)} ] && printf '%s\\n' ${sq(f)}`).join("; ") + "; true").catch(() => undefined);
        there = out === undefined ? new Set(named) : new Set(out.split("\n").filter(Boolean));
      }
      const d = dropMissingFiles(rec.agent, args, r.local ? existsSync : (f) => there.has(f));
      args = d.args;
      if (d.dropped.length) w.opts.notify?.("warn", `wake:${pane}`, `${rec.agent} in ${pane} resumed without ${d.dropped.join(", ")} (gone)`);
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
        await w.awaitAgentReady(pane, rec.agent);
      }
      delete w.asleep[pane];
      w.saveAsleep();
      w.changed(r.m.meta.id);
    })().finally(() => w.wakeOps.delete(pane));
    w.wakeOps.set(pane, op);
  }
  await op;
  await w.refresh();
  return true;
}

/**
 * Start an agent that exited again in its pane, on the conversation it had (a message to it does this): codex
 * resumes its thread, or starts fresh when that is gone. False if the pane has a live agent, or nothing about it
 * was remembered while it ran.
 */
export async function resumeExited(w: Workspaces, pane: string): Promise<boolean> {
  const id = w.canonId(pane);
  const rec = w.last[id];
  const p = w.model.panes.find((x) => x.id === id);
  if (!rec || p?.agent) return false;
  let op = w.wakeOps.get(pane);
  if (!op) {
    op = (async () => {
      const r = w.route(pane);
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
        await w.awaitAgentReady(pane, rec.agent);
      }
      w.changed(r.m.meta.id);
    })().finally(() => w.wakeOps.delete(pane));
    w.wakeOps.set(pane, op);
  }
  await op;
  await w.refresh();
  return true;
}

/** Wait until the agent's input box is drawn again (or it asks something, like a folder-trust question). */
export async function awaitAgentReady(w: Workspaces, pane: string, agent: string) {
  const r = w.route(pane);
  await Bun.sleep(1500);
  for (const end = Date.now() + 90_000; Date.now() < end; await Bun.sleep(300)) {
    const screen = await r.backend.readScreen(r.raw, true).catch(() => "");
    if (inputText(agent, screen) !== undefined || parseMenu(screen, agent) || screenOverlay(screen, agent)?.hint) return;
  }
}
