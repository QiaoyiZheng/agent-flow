// A team member's session over time: why it stays, disconnecting it, closing or archiving it when it has nothing
// left to do, bringing an archived one back, and whether the user talked with it. Functions of Teams (teams.ts),
// which keeps the state and calls them.

import { AfError } from "./errors.ts";
import { type Team } from "./teams.ts";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { type AgentKind } from "@af/core";
import { type Member } from "@af/core";
import { currentTicket } from "@af/core";
import { pendingMessages } from "@af/core";
import { ticketList } from "@af/core";
import type { Teams } from "./teams.ts";

/**
 * Why a member's session stays (undefined: it has nothing left to do and may be closed). It stays when it stands
 * for a whole team, works, has a result not taken yet, has a ticket or a message waiting, or the user has been
 * talking with it. In a router's team that still runs, the router may give any member more work.
 */
export function keepReason(self: Teams, t: Team, m: Member): string | undefined {
  const w = self.opts.w;
  if (m.team) return "a team";
  const p = w.model.panes.find((x) => x.id === m.paneId);
  const busy = !!p?.agent && (p.agentStatus === "working" || p.agentStatus === "blocked" || !!p.asking || !!p.background);
  const mine = ticketList(t.state).filter((k) => k.assignee === m.name);
  const open = mine.filter((k) => k.status !== "closed");
  const talking = (w.lastTyped(m.paneId!) ?? 0) > self.clock() - 10 * 60_000; // keys in its terminal just now
  if (busy) return "working";
  if (talking) return "the user talks with it";
  if (t.state.stopped) return undefined; // its team is over: nothing more will come
  if (t.state.meta?.mode === "router") return m.name === t.state.meta.manager.member ? "the router of a running team" : "its team's router may give it more work";
  if (open[0]?.status === "submitted") return "its result waits in your queue";
  if (open.length) return "working";
  if (pendingMessages(t.state, m.name).length) return "has a message waiting";
  return undefined;
}

/**
 * Disconnect a member from its manager (the Channels tab): it goes on as an independent session. Its open tickets
 * close (cancelled), what waits for it or for its manager from it is dropped, and the team does not watch it any
 * more. Its pane and its agent are not touched. Not for a member that stands for a team, or a team's router.
 */
export function detach(self: Teams, teamId: string, name: string) {
  const t = self.teams.get(teamId);
  const m = t?.state.members[name];
  if (!t || !m) throw new AfError("unknown_member", `no member ${name} in team ${teamId}`, 404);
  if (m.team) throw new AfError("forbidden", `${name} stands for a whole team: stop that team instead`, 403);
  if (m.name === t.state.meta?.manager.member) throw new AfError("forbidden", "a team's router cannot be disconnected: stop the team instead", 403);
  if (m.detached) return { member: name, dropped: 0 };
  const out = pendingMessages(t.state, m.name).map((o) => o.id);
  if (out.length) self.emit(t, { type: "message.dropped", at: self.now(), ids: out });
  const items = t.state.queue.filter((q) => q.from === m.name && q.state !== "handled").map((q) => q.seq);
  if (items.length) self.emit(t, { type: "queue.handled", at: self.now(), seqs: items });
  for (const k of ticketList(t.state).filter((x) => x.assignee === m.name && x.status !== "closed")) self.emit(t, { type: "ticket.closed", at: self.now(), id: k.id, outcome: "cancelled", note: "the user disconnected it" });
  self.emit(t, { type: "member.detached", at: self.now(), name });
  return { member: name, dropped: out.length + items.length };
}

/** Drop one message waiting on a parent channel: one agent-flow will type into a member, or a queue item from it. */
export function dropMessage(self: Teams, teamId: string, ref: string) {
  const t = self.teams.get(teamId);
  if (!t) throw new AfError("no_team", `no team ${teamId}`, 404);
  if (/^q\d+$/.test(ref)) {
    const seq = Number(ref.slice(1));
    if (!t.state.queue.some((q) => q.seq === seq && q.state !== "handled")) throw new AfError("gone", "that item is not waiting any more", 404);
    self.emit(t, { type: "queue.handled", at: self.now(), seqs: [seq] });
  } else {
    if (!t.state.outbox.some((o) => o.id === ref && !o.delivered)) throw new AfError("gone", "that message is not waiting any more", 404);
    self.emit(t, { type: "message.dropped", at: self.now(), ids: [ref] });
  }
  return { ok: true };
}

/** Send a message along a parent channel: to the member (as af tell would), or into its manager's queue. */
export async function sendOnChannel(self: Teams, teamId: string, name: string, toChild: boolean, text: string) {
  const t = self.teams.get(teamId);
  const m = t?.state.members[name];
  if (!t || !m || m.detached) throw new AfError("unknown_member", `no member ${name} in team ${teamId}`, 404);
  if (!text.trim()) throw new AfError("empty", "nothing to send");
  if (toChild) {
    await self.unarchive(m);
    if (m.status === "exited") throw new AfError("member_exited", `${name} has exited`);
    const k = currentTicket(t.state, m.name) ?? ticketList(t.state).filter((x) => x.assignee === m.name).at(-1);
    self.queueMessage(t, { member: m.name, kind: "tell", ticket: k?.id, text: `[agent-flow] From the user: ${text.trim()}` });
    return { to: name };
  }
  const k = currentTicket(t.state, m.name) ?? ticketList(t.state).filter((x) => x.assignee === m.name).at(-1);
  self.enqueue(t, { kind: "report", ticket: k?.id, from: m.name, text: `(sent by the user on the channel with ${m.name}) ${text.trim()}` });
  return { to: "its manager's queue" };
}

/**
 * Put a member's session away: archived (its pane closes, and work given to it later starts it again on its
 * conversation), or closed for good when it cannot be archived (its conversation is not known, no archive).
 * Marked first: a member whose pane closes is otherwise reported as exited.
 */
export async function closeMember(self: Teams, t: Team, m: Member, reason = "finished its work") {
  if (self.opts.archive) {
    try {
      await self.opts.archive(m.paneId!, reason);
      return;
    } catch {}
  }
  self.setStatus(t, m.name, "exited");
  await self.opts.w.close(m.paneId!).catch(() => {});
}

/** The live member whose session is in `pane` (not one that stands for a team). */
export function memberAt(self: Teams, pane: string): { team: string; member: string; kind: AgentKind; title?: string } | undefined {
  for (const t of self.teams.values())
    for (const m of Object.values(t.state.members))
      if (m.paneId === pane && m.status !== "exited" && !m.team) return { team: t.id, member: m.name, kind: m.kind, title: ticketList(t.state).filter((k) => k.assignee === m.name).at(-1)?.title };
  return undefined;
}

/**
 * Why the session in `pane` cannot be archived: it hands out work that still goes on (its results would have
 * nowhere to go), or it routes a running team.
 */
export function archiveBlock(self: Teams, pane: string): string | undefined {
  for (const t of self.teams.values()) {
    if (!t.state.meta || t.state.stopped || self.managerPane(t) !== pane) continue;
    if (t.state.meta.mode === "router") return `it routes team ${t.id}: stop the team first`;
    const live = Object.values(t.state.members).filter((m) => m.status !== "exited" && !m.detached);
    if (live.length) return `sessions it started still run (${live.map((m) => m.name).slice(0, 4).join(", ")}): archive or close them first`;
    if (t.state.queue.some((q) => q.state !== "handled")) return "results wait in its queue";
  }
  return undefined;
}

/** The member was archived under `archive`: it has no pane until it is restored. */
export function markArchived(self: Teams, teamId: string, name: string, archive: string) {
  const t = self.teams.get(teamId);
  if (t?.state.members[name]) self.emit(t, { type: "member.archived", at: self.now(), name, archive });
}

/** Undo markArchived when the pane could not be closed after all. */
export function unmarkArchived(self: Teams, teamId: string, name: string) {
  const t = self.teams.get(teamId);
  const m = t?.state.members[name];
  if (t && m?.archived && m.paneId && m.tabId) self.emit(t, { type: "member.restored", at: self.now(), name, paneId: m.paneId, tabId: m.tabId });
}

/**
 * A new tab for an archived member, where its team puts its members (with the member's environment), or
 * undefined when the team cannot place it (its workspace is closed, its machine away): the archive then finds
 * another place and calls memberRestored itself.
 */
export async function placeArchived(self: Teams, teamId: string, name: string, cwd: string): Promise<{ paneId: string; tabId: string } | undefined> {
  const t = self.teams.get(teamId);
  const m = t?.state.members[name];
  if (!t || !m || !t.state.meta) return undefined;
  try {
    const host = self.host(m.machine);
    const ws = (t.state.meta.machine ?? "local") === host.machine ? t.state.meta.workspace : t.state.meta.workspaces?.[host.machine];
    if (!ws || !self.opts.w.model.workspaces.some((x) => x.id === ws)) return undefined;
    return await self.tabFor(t, host, name, cwd, await self.env(t, host, m.protocol === "none" ? undefined : name));
  } catch {
    return undefined;
  }
}

/** The archived member has a pane again. */
export function memberRestored(self: Teams, teamId: string, name: string, place: { paneId: string; tabId: string }) {
  const t = self.teams.get(teamId);
  if (!t?.state.members[name]) return;
  t.gone.delete(name);
  t.placedAt.set(name, self.clock());
  self.emit(t, { type: "member.restored", at: self.now(), name, ...place });
}

/** Work for an archived member: it gets a pane again first (its agent starts when the work is typed in). */
export async function unarchive(self: Teams, m: Member) {
  if (!m.archived) return;
  if (!self.opts.restore) throw new AfError("member_archived", `${m.name} is archived and self server cannot restore it`);
  await self.opts.restore(m.archived);
}

/**
 * A main session hands off (handoff.ts): close the sessions it started that have nothing left to do (keepReason).
 * Returns who was closed, and who goes on (with their tickets).
 */
export async function closeFinished(self: Teams, mainPane: string): Promise<{ closed: string[]; running: { name: string; ticket?: string; title?: string; stage: string }[] }> {
  const t = self.directTeamOf(mainPane);
  const out = { closed: [] as string[], running: [] as { name: string; ticket?: string; title?: string; stage: string }[] };
  if (!t) return out;
  for (const m of Object.values(t.state.members)) {
    if (m.status === "exited" || !m.paneId) continue;
    const why = self.keepReason(t, m) ?? ((await self.talkedWith(t, m)) ? "the user has talked with it" : undefined);
    if (why) {
      const mine = ticketList(t.state).filter((k) => k.assignee === m.name);
      const k = mine.find((x) => x.status !== "closed") ?? mine.at(-1);
      out.running.push({ name: m.name, ticket: k?.id, title: k?.title, stage: why });
      continue;
    }
    await self.closeMember(t, m);
    out.closed.push(m.name);
  }
  return out;
}

/** The sessions of all teams (running or over) that have nothing left to do: for the "close idle" button. */
export async function idleMembers(self: Teams): Promise<{ team: string; member: string; pane: string; agent: string; title?: string; talked: boolean }[]> {
  const found: { t: Team; m: Member }[] = [];
  for (const t of self.teams.values()) {
    if (!t.state.meta) continue;
    for (const m of Object.values(t.state.members)) {
      if (m.status === "exited" || !m.paneId || !self.opts.w.model.panes.some((p) => p.id === m.paneId && p.agent)) continue;
      if (!self.keepReason(t, m)) found.push({ t, m });
    }
  }
  const talked = new Map<Member, boolean>();
  for (let i = 0; i < found.length; i += 8) await Promise.all(found.slice(i, i + 8).map(async ({ t, m }) => talked.set(m, await self.talkedWith(t, m).catch(() => false))));
  return found.map(({ t, m }) => ({ team: t.id, member: m.name, pane: m.paneId!, agent: m.kind, title: ticketList(t.state).filter((k) => k.assignee === m.name).at(-1)?.title, talked: !!talked.get(m) }));
}

/** When the user last talked with a member directly (its turns agent-flow took for theirs: userTalked). */
export function talkedAt(self: Teams, t: Team, member: string): string | undefined {
  let map = self.talks.get(t.id);
  if (!map) {
    map = new Map();
    try {
      for (const line of readFileSync(join(t.dir, "events.jsonl"), "utf8").split("\n")) {
        if (!line.includes("the user talked with it")) continue;
        const e = JSON.parse(line);
        const who = e.type === "ticket.closed" && e.note === "the user talked with it" ? t.state.tickets[e.id]?.assignee : undefined;
        if (who) map.set(who, e.at);
      }
    } catch {}
    self.talks.set(t.id, map);
  }
  return map.get(member);
}

/**
 * Whether the user has talked with a member's session directly: agent-flow saw it (talkedAt), or its conversation
 * has a message that neither agent-flow nor its manager typed (before agent-flow told those turns apart).
 */
export async function talkedWith(self: Teams, t: Team, m: Member): Promise<boolean> {
  if (self.talkedAt(t, m.name)) return true;
  if (!m.paneId || !self.opts.peek) return false;
  const pk = await self.opts.peek(m.paneId).catch(() => undefined);
  return (pk?.userTexts ?? []).some((u) => u.trim() && !u.startsWith("[agent-flow]") && !self.typedByUs(t, m, u));
}

/** Close the member in `pane` of team `team` (idle.ts checked it has nothing left to do). */
export async function closeIdleMember(self: Teams, team: string, member: string) {
  const t = self.teams.get(team);
  const m = t?.state.members[member];
  if (t && m?.paneId) await self.closeMember(t, m);
}
