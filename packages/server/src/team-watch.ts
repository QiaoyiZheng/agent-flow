// The team loop's work on one member: what its screen and its conversation say (a turn ended, a question, stuck,
// exited), delivering its tickets and messages by typing, and telling the manager. Functions of Teams (teams.ts),
// which keeps the state and calls them.

import { type Menu } from "./menu.ts";
import { type Overlay } from "./menu.ts";
import { type Peek } from "./transcripts/peek.ts";
import { TRANSIENT } from "./transcripts/peek.ts";
import { type Team } from "./teams.ts";
import { existsSync } from "node:fs";
import { firstLine } from "./teams.ts";
import { hostPathOf } from "./hosts.ts";
import { join } from "node:path";
import { noticeOptions } from "./teams.ts";
import { readFileSync } from "node:fs";
import { toStatus } from "./teams.ts";
import { writeFileSync } from "node:fs";
import { type Member } from "@af/core";
import { type Ticket } from "@af/core";
import { byPriority } from "@af/core";
import { currentTicket } from "@af/core";
import { isApproval } from "@af/core";
import { lastTurnMark } from "@af/core";
import { pendingMessages } from "@af/core";
import { queued } from "@af/core";
import { takenUnhandled } from "@af/core";
import { ticketList } from "@af/core";
import { waitingTickets } from "@af/core";
import type { Teams } from "./teams.ts";

export async function watchMember(self: Teams, t: Team, m: Member) {
  const w = self.opts.w;
  // a member on a machine that is not connected right now: nothing can be known or done until it is back
  if (m.machine && m.machine !== "local" && w.model.machines.find((x) => x.id === w.primaryOf(m.machine!))?.state !== "online") return;
  const p = w.model.panes.find((x) => x.id === m.paneId);
  const now = self.clock();
  // a pane just made on another machine shows up in Herdr's model a few seconds later
  if (!p && now - (t.placedAt.get(m.name) ?? 0) < 20_000) return;
  // gone: no pane, or a pane whose agent has exited (twice in a row: Herdr's detection can blink)
  if (!p || !p.agent) {
    if (m.status === "exited") return;
    const n = (t.gone.get(m.name) ?? 0) + 1;
    t.gone.set(m.name, n);
    if (n < 2) return;
    self.setStatus(t, m.name, "exited");
    const k = currentTicket(t.state, m.name) ?? waitingTickets(t.state, m.name)[0];
    if (k) self.enqueue(t, { kind: "exited", ticket: k.id, from: m.name, text: `${m.name} (${m.kind}) exited${p ? " (its terminal is a shell now)" : " (its pane was closed)"} while on ${k.id}. Give the work to a new member if it should go on.` });
    return;
  }
  t.gone.delete(m.name);
  const status = toStatus(p.agentStatus);
  if (m.status !== status && !(m.status === "blocked" && status === "unknown")) self.setStatus(t, m.name, status);
  const k = currentTicket(t.state, m.name);

  // a question on screen: a task question goes to the manager; a permission prompt is the user's (Needs you)
  if (p.asking || p.agentStatus === "blocked") {
    const screen = await w.screenState(m.paneId!).catch(() => ({}) as { menu?: Menu; overlay?: Overlay });
    const menu = screen.menu;
    const notice = (screen.overlay?.lines ?? []).filter((l) => l.trim()).join(" ");
    const question = (menu ? [...menu.question, ...(menu.code ?? [])].join(" ") : (p.asking ?? notice)).replace(/\s+/g, " ").trim();
    const approval = !menu || isApproval(question) || isApproval(menu.options.map((o) => o.label).join(" "));
    const about = k ?? waitingTickets(t.state, m.name)[0];
    // once per question, also across restarts: an item about the same question since it appeared (the pane's status
    // changed when the dialog came up, and that time is kept across restarts)
    const since = p.statusAt ? Date.parse(p.statusAt) : 0;
    const known = t.state.queue.some((q) => q.from === m.name && (q.kind === "asking" || q.kind === "approval") && q.text.includes(firstLine(question, 200)) && (q.state !== "handled" || Date.parse(q.at) >= since));
    if (about && question && t.asked.get(m.name) !== question && !known) {
      t.asked.set(m.name, question);
      if (!approval && k) self.enqueue(t, { kind: "asking", ticket: k.id, from: m.name, text: question, options: menu!.options.map((o) => o.label) });
      // a permission or trust prompt, or a notice: the user's, unless they let the manager answer those
      else self.promptItem(t, m, about.id, question, screen);
    }
    return;
  }
  if (t.asked.has(m.name)) {
    // answered (by the manager, or the user on its card): an item nobody took is out of date
    t.asked.delete(m.name);
    const stale = t.state.queue.filter((q) => (q.kind === "asking" || q.kind === "approval") && q.from === m.name && q.state === "queued").map((q) => q.seq);
    if (stale.length) self.emit(t, { type: "queue.handled", at: self.now(), seqs: stale });
  }

  // working again after its ticket was closed, with nothing new for it: it went on by itself (a background task
  // woke it, or someone typed to it). Open the ticket again, so its next result reaches the manager.
  if (status === "working" && !k && !waitingTickets(t.state, m.name).length && !pendingMessages(t.state, m.name).length) {
    const last = ticketList(t.state).filter((x) => x.assignee === m.name).at(-1);
    const since = p.statusAt ? Date.parse(p.statusAt) : now;
    if (last && last.status === "closed" && last.outcome === "done" && !last.team && last.closedAt && since > Date.parse(last.closedAt))
      self.emit(t, { type: "ticket.resumed", at: self.now(), id: last.id });
  }

  // working: is the conversation still growing?
  if (status === "working") {
    if (k && k.status === "working" && self.opts.peek) {
      const seen = t.sizes.get(m.name);
      if (!seen || now - seen.at >= 30_000) {
        const pk = await self.opts.peek(m.paneId!).catch(() => undefined);
        const size = pk?.size;
        if (!seen || seen.size !== size) t.sizes.set(m.name, { size, since: now, at: now });
        else {
          seen.at = now;
          if (now - seen.since >= (self.opts.stuckMs ?? 600_000) && seen.reported !== seen.since) {
            seen.reported = seen.since;
            const screen = await w.read(m.paneId!, 12).catch(() => "");
            self.enqueue(t, { kind: "stuck", ticket: k.id, from: m.name, text: `${m.name} has been working for ${Math.round((now - seen.since) / 60_000)} min without writing to its conversation. Its screen ends with:\n${screen.trimEnd()}` });
          }
        }
      }
    }
    t.typing.delete(m.name);
    return;
  }
  t.sizes.delete(m.name);
  if (!w.isFree(m.paneId!)) return;
  const typed = t.typing.get(m.name);
  if (typed && now - typed < 15_000) return;
  t.typing.delete(m.name);
  const changed = p.statusAt ? Date.parse(p.statusAt) : 0;
  const settled = !changed || now - changed >= (self.opts.settleMs ?? 6000);

  // a turn that ended since the ticket was last dealt with: done or idle and no longer waiting on background work
  // (a Monitor, a background command): Workspaces.settled. Waiting on background work is not the end of the job.
  if (k && k.status === "working" && changed > self.turnMark(t, k) && settled && w.settled(m.paneId!) && t.looked.get(m.name) !== changed) {
    // a notice or a question on its screen (Herdr can report "done" while one is up, and the question check runs
    // only every few seconds): it waits for an answer, it has not finished. Looked at once per status change.
    if (await self.waitsOnScreen(t, m, k)) {
      t.looked.set(m.name, changed);
      return;
    }
    if (await self.turnEnded(t, m, k, changed)) return;
  }
  if (!settled) return;

  // something to type in: a message first (a follow-up, an answer, the router's brief), else its next ticket. A
  // change of the project context does not wake a session stopped for being idle: it gets it when it is back.
  const msg = pendingMessages(t.state, m.name).find((x) => !(x.kind === "context" && p.asleep));
  if (msg) {
    if (msg.kind === "context" && m.machine && m.machine !== "local") {
      const host = self.host(m.machine);
      await host.writeFile(self.agentMdFor(t, m.machine), self.agentMd(t, m.machine));
    }
    if (await self.type(t, m, msg.text)) {
      self.emit(t, { type: "message.delivered", at: self.now(), id: msg.id });
      if (msg.ticket && (msg.kind === "tell" || msg.kind === "reply" || msg.kind === "continue")) {
        const tk = t.state.tickets[msg.ticket];
        if (tk && tk.status === "submitted" && msg.kind === "tell") self.emit(t, { type: "ticket.reopened", at: self.now(), id: tk.id });
      }
    }
    return;
  }
  if (!k) {
    const next = waitingTickets(t.state, m.name)[0];
    if (next) {
      try {
        self.writeAgentMd(t); // its first part is agent-flow's: as self version of agent-flow writes it
        await self.mirror(t, m, next);
        const text = self.taskMessage(t, m, next);
        if (await self.type(t, m, text, true)) self.emit(t, { type: "ticket.delivered", at: self.now(), id: next.id });
      } catch (e) {
        if (next.deliveryError !== (e as Error).message) self.emit(t, { type: "ticket.delivery_failed", at: self.now(), id: next.id, error: (e as Error).message });
      }
    }
  }
}

/**
 * Whether a member that looks finished shows a question or a notice instead (claude's notices, like the one about
 * auto mode billing, wait for Enter; Herdr may call that "done"). If so, its manager hears it once: a question
 * about the task it may answer (af answer); anything else is the user's, so it only hears that the member waits.
 */
export async function waitsOnScreen(self: Teams, t: Team, m: Member, k: Ticket): Promise<boolean> {
  const st = await self.opts.w.screenState(m.paneId!).catch(() => ({}) as { menu?: undefined; overlay?: undefined });
  if (!st.menu && !st.overlay) return false;
  const text = st.menu
    ? [...st.menu.question, ...(st.menu.code ?? [])].join(" ").replace(/\s+/g, " ").trim()
    : (st.overlay!.lines ?? []).filter((l) => l.trim()).join(" ").replace(/\s+/g, " ").trim();
  const head = firstLine(text, 200);
  const known = t.state.queue.some((q) => q.from === m.name && (q.kind === "asking" || q.kind === "approval") && q.text.includes(head) && q.state !== "handled");
  if (known || !head) return true;
  t.asked.set(m.name, text);
  const approval = !st.menu || isApproval(text) || isApproval(st.menu.options.map((o) => o.label).join(" "));
  if (!approval) self.enqueue(t, { kind: "asking", ticket: k.id, from: m.name, text, options: st.menu!.options.map((o) => o.label) });
  else self.promptItem(t, m, k.id, text, st, true);
  return true;
}

/**
 * The queue item for a permission or trust prompt, or a notice, on a member's screen. They are the user's (Needs
 * you shows them): the manager hears only that the member waits. When the user lets the manager answer them
 * (delegate), the item has the options and how to answer.
 */
export function promptItem(self: Teams, t: Team, m: Member, ticket: string, text: string, st: { menu?: Menu; overlay?: Overlay }, unfinished = false) {
  const head = firstLine(text, 200);
  const what = st.menu ? "prompt" : "notice";
  const options = st.menu ? st.menu.options.map((o) => o.label) : noticeOptions(st.overlay).map((o) => o.label);
  if (t.state.meta!.delegate && options.length)
    self.enqueue(t, {
      kind: "approval",
      ticket,
      from: m.name,
      text: `A ${what} on its screen: "${head}". The user lets you answer prompts like this for them (folder trust, permissions, notices): answer as they would. Allow what its task needs; anything destructive or outside the task, leave to them (af queue done <seq>: it stays in their Needs you).${unfinished ? " It has not finished its task." : ""}`,
      options,
    });
  else
    self.enqueue(t, {
      kind: "approval",
      ticket,
      from: m.name,
      text: `Waiting for the user to answer a ${what} on its screen: "${head}". Only the user can answer it (in agent-flow, on that session's pane, or in their Needs you); do not answer it yourself.${unfinished ? " It has not finished its task." : ""}`,
    });
}

/** When the ticket's current turn of work began: a turn that ended after it is new. */
export function turnMark(self: Teams, t: Team, k: Ticket) {
  const sent = t.state.outbox.filter((o) => o.ticket === k.id && o.delivered).map((o) => Date.parse(o.delivered!));
  return Math.max(lastTurnMark(t.state, k), ...sent);
}

/**
 * Whether the turn that just ended was the user's: its ticket opened again by itself after its result was taken
 * (ticket.resumed), and the last message in its conversation is one agent-flow did not type, written after that
 * result was taken. (A background task that wakes it adds no message: its last one is then agent-flow's, or older.)
 */
export function userTalked(self: Teams, t: Team, m: Member, k: Ticket, pk: Peek | undefined) {
  if (!k.resumed || pk?.lastUser === undefined || !pk.lastUser.trim()) return false;
  const at = pk.lastUserAt ? Date.parse(pk.lastUserAt) : NaN;
  if (k.resumedAfter && !Number.isNaN(at) && at < Date.parse(k.resumedAfter)) return false;
  return !self.typedByUs(t, m, pk.lastUser);
}

/** Whether this message is one of agent-flow's notes to the member that the project context changed. */
export function isContextMessage(self: Teams, t: Team, m: Member, text: string) {
  const n = (s: string) => s.replace(/\s+/g, " ").trim();
  const head = n(text).slice(0, 80);
  return t.state.outbox.some((o) => o.member === m.name && o.kind === "context" && o.delivered && !o.dropped && n(o.text).startsWith(head));
}

/** Whether agent-flow typed this message to the member (a task, af tell, an answer, "continue"), not the user. */
export function typedByUs(self: Teams, t: Team, m: Member, text: string) {
  const n = (s: string) => s.replace(/\s+/g, " ").trim();
  const got = n(text);
  const ours = [
    ...t.state.outbox.filter((o) => o.member === m.name).map((o) => o.text),
    // the task as written: the message around it was worded otherwise by earlier versions of agent-flow
    ...ticketList(t.state)
      .filter((x) => x.assignee === m.name)
      .map((x) => {
        try {
          return readFileSync(join(self.ticketDir(t, x.id), "task.md"), "utf8");
        } catch {
          return "";
        }
      }),
    ...ticketList(t.state)
      .filter((x) => x.assignee === m.name)
      .map((x) => {
        try {
          return self.taskMessage(t, m, x);
        } catch {
          return ""; // its task.md is gone
        }
      }),
  ];
  return ours.some((o) => {
    const head = n(o).slice(0, 80);
    return !!head && (got.includes(head) || (got.length >= 12 && n(o).includes(got.slice(0, 80))));
  });
}

/** A member finished a turn on its ticket. Returns true when something was typed (or the turn was dealt with). */
export async function turnEnded(self: Teams, t: Team, m: Member, k: Ticket, changed: number): Promise<boolean> {
  const now = self.clock();
  if (m.protocol === "member" && now - changed < (self.opts.noSubmitMs ?? 20_000)) return false; // it may still submit
  // waiting for an answer to its question, or about to get a message: not a turn that ended without a result
  const waiting = t.state.queue.some((q) => q.kind === "ask" && q.from === m.name && q.state !== "handled") || pendingMessages(t.state, m.name).length > 0;
  if (m.protocol === "member" && waiting) {
    t.looked.set(m.name, changed);
    return false;
  }
  t.looked.set(m.name, changed);
  const pk = await self.opts.peek?.(m.paneId!).catch(() => undefined);
  // a passing API error: tell it to go on, three times at most
  if (pk?.error && TRANSIENT.test(pk.error)) {
    const tries = t.state.outbox.filter((o) => o.ticket === k.id && o.kind === "continue").length;
    if (tries < 3) {
      self.queueMessage(t, { member: m.name, kind: "continue", ticket: k.id, text: "continue" });
      return false;
    }
    self.enqueue(t, { kind: "error", ticket: k.id, from: m.name, text: `${m.name} keeps failing with: ${firstLine(pk.error, 300)} (told to continue 3 times)` });
    return true;
  }
  // no reply in its conversation (none found, or it stopped before writing one): the end of its screen instead
  const screen = pk?.reply ? "" : (await self.opts.w.read(m.paneId!, 25).catch(() => "")).trimEnd();
  const reply = pk?.reply ?? (screen ? `(no reply found in its conversation; its screen ends with:)\n${screen}` : "");
  // its reply to a change of the project context ("read it"): nothing for its manager
  if (k.resumed && pk?.lastUser && self.isContextMessage(t, m, pk.lastUser)) {
    self.emit(t, { type: "ticket.closed", at: self.now(), id: k.id, outcome: "done", note: "read the new project context" });
    return true;
  }
  if (m.protocol === "none" && self.userTalked(t, m, k, pk)) {
    // the user talked with it after its result was taken: that conversation is theirs, its manager does not hear
    // each reply. What it changes for the work, the session reports itself (af report, as its task says).
    self.emit(t, { type: "ticket.closed", at: self.now(), id: k.id, outcome: "done", note: "the user talked with it" });
    self.talkedAt(t, m.name);
    self.talks.get(t.id)?.set(m.name, self.now());
    return true;
  }
  if (m.protocol === "none") {
    const file = join(self.ticketDir(t, k.id), "result.md");
    writeFileSync(file, `${reply || "(no reply found)"}\n`);
    self.emit(t, { type: "ticket.submitted", at: self.now(), id: k.id, report: { status: pk?.error ? "failed" : "ready", note: firstLine(reply), auto: true, at: self.now() } });
    self.enqueue(t, { kind: "turn", ticket: k.id, from: m.name, text: [pk?.error ? `ended with an error: ${firstLine(pk.error, 300)}` : "", reply.slice(0, 400)].filter(Boolean).join("\n"), path: file });
  } else {
    self.enqueue(t, { kind: "turn", ticket: k.id, from: m.name, text: `Its last reply:\n${(reply || "(none)").slice(-400)}${pk?.error ? `\nIt ended with an error: ${firstLine(pk.error, 300)}` : ""}\nTell it what to do (af tell ${k.id} "..."), or close the ticket.` });
  }
  return true;
}

/** What a member is sent for a ticket. */
/**
 * A member on another machine reads its ticket there: task.md, and the inputs from the team's folder, are copied
 * to the same place under that machine's ~/.agent-flow before the ticket is typed in.
 */
export async function mirror(self: Teams, t: Team, m: Member, k: Ticket) {
  if (!m.machine || m.machine === "local") return;
  const host = self.host(m.machine);
  const dir = self.ticketDir(t, k.id);
  await host.writeFile(self.agentMdFor(t, m.machine), self.agentMd(t, m.machine));
  await host.writeFile(hostPathOf(host, self.opts.home, join(dir, "task.md")), readFileSync(join(dir, "task.md"), "utf8"));
  for (const f of k.inputs)
    if (f.startsWith(`${t.dir}/`) && existsSync(f)) await host.writeFile(hostPathOf(host, self.opts.home, f), readFileSync(f, "utf8"));
}

/** The ticket folder as the member sees it: on its machine. */
export function ticketDirFor(self: Teams, t: Team, m: Member, id: string) {
  const dir = self.ticketDir(t, id);
  return m.machine && m.machine !== "local" ? hostPathOf(self.host(m.machine), self.opts.home, dir) : dir;
}

export function taskMessage(self: Teams, t: Team, m: Member, k: Ticket) {
  const local = self.ticketDir(t, k.id);
  const task = readFileSync(join(local, "task.md"), "utf8").trim();
  const dir = self.ticketDirFor(t, m, k.id);
  const there = (f: string) => (m.machine && m.machine !== "local" ? hostPathOf(self.host(m.machine), self.opts.home, f) : f);
  // its first ticket: agent.md first (agent-flow's rules for it, and the project context); later ones are told
  // when the context changes (publishContext)
  const first = ticketList(t.state).find((x) => x.assignee === m.name)?.id === k.id;
  const agentMd = self.agentMdFor(t, m.machine);
  if (m.protocol === "none") {
    const body = task.length > 1500 ? `Your task is in ${join(dir, "task.md")}. Read it and do it.` : task;
    const head = first ? `Before you start, read ${agentMd}: how you work with agent-flow, and the project context (you are told when it changes).\n\n` : "";
    return `${head}${body}\n\n(agent-flow ticket ${k.id}${k.branch ? `, on branch ${k.branch}` : ""}: when you finish, end your reply with a short summary of the result.${first ? "" : ` Your instructions: ${agentMd}.`})`;
  }
  const parts = [
    `[agent-flow] Ticket ${k.id} for you${k.round > 1 ? ` (thread ${k.thread}, round ${k.round})` : ""}: ${k.title}.`,
    ...(first ? [`Before you start, read ${agentMd} (the project context the router keeps; you are told when it changes).`] : []),
    `Read ${join(dir, "task.md")} and do it.`,
    ...(k.inputs.length ? [`Read first: ${k.inputs.map(there).join(", ")}.`] : []),
    ...(k.note ? [`Router's note: ${k.note}`] : []),
    `Work in ${m.cwd}.`,
    `When finished, write ${join(dir, "result.md")}, then run: af submit --status ready --note "<one line>" (or blocked / failed / dropped).`,
  ];
  return parts.join(" ");
}

/** Tell the manager about new queue items, and remind a router of items it took and left. */
export async function tellManager(self: Teams, t: Team) {
  const pane = self.managerPane(t);
  if (!pane) return;
  const mgr = t.state.meta!.manager.member ? t.state.members[t.state.meta!.manager.member] : undefined;
  if (mgr && (t.starting.has(mgr.name) || pendingMessages(t.state, mgr.name).length)) return; // the brief goes first
  const w = self.opts.w;
  if (!w.isFree(pane)) return;
  const p = w.model.panes.find((x) => x.id === pane);
  const now = self.clock();
  const changed = p?.statusAt ? Date.parse(p.statusAt) : 0;
  if (changed && now - changed < Math.min(self.opts.settleMs ?? 6000, 3000)) return; // statuses flicker
  if (mgr) {
    const typed = t.typing.get(mgr.name);
    if (typed && now - typed < 15_000) return;
  }
  // a session agent-flow did not start may not have af on its PATH: the full path, on the manager's machine
  const af = t.state.meta!.mode === "direct" ? self.afPathOn(t.state.meta!.machine) : "af";
  const waiting = byPriority(queued(t.state));
  const fresh = waiting.filter((q) => !q.notified);
  if (waiting.length) {
    const key = waiting.map((q) => q.seq).join(",");
    const again = !fresh.length && t.notice && now - t.notice.at >= (self.opts.renotifyMs ?? 30_000) && (!changed || changed <= t.notice.at || now - changed >= (self.opts.renotifyMs ?? 30_000));
    if (fresh.length || again || (!t.notice && waiting.length)) {
      if (again && t.notice!.times >= 2) {
        self.raise(t, { id: "notice", kind: "notice_ignored", text: `${waiting.length} item(s) wait in the queue of ${t.state.meta!.mode === "router" ? "the router" : "self session"}, which has not taken them.` });
        return;
      }
      const text = `[agent-flow] ${waiting.length} new in your queue: ${waiting
        .slice(0, 4)
        .map((q) => self.shortItem(t, q))
        .join("; ")}${waiting.length > 4 ? "; …" : ""}. Run: ${af} queue take`;
      if (await self.type(t, mgr, text)) {
        if (fresh.length) self.emit(t, { type: "queue.notified", at: self.now(), seqs: fresh.map((q) => q.seq) });
        t.notice = { at: now, times: (t.notice?.key === key ? t.notice.times : 0) + 1, key };
      }
    }
    return;
  }
  // a router that took items and left some without an action
  if (t.state.meta!.mode === "router" && (!changed || now - changed >= (self.opts.settleMs ?? 6000))) {
    const left = takenUnhandled(t.state);
    const fresh2 = left.filter((q) => !t.reminded.has(q.seq));
    if (fresh2.length) {
      for (const q of fresh2) t.reminded.add(q.seq);
      await self.type(t, mgr, `[agent-flow] You took ${left.length} queue item(s) and did not act on: ${left.map((q) => `#${q.seq}${q.ticket ? ` ${q.ticket}` : ""}`).join(", ")}. Act on each (af ticket open --from / af ticket close / af reply / af answer / af tell / af report), or: af queue done <seq>.`);
    } else if (left.length && left.every((q) => t.reminded.has(q.seq)))
      self.raise(t, { id: "unhandled", kind: "unhandled", text: `The router left ${left.length} queue item(s) without acting on them.` });
  }
}
