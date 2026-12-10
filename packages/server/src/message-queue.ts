// Messages to an agent: sent now when it is free, else held until its turn ends (or steered into the turn).
// Functions of Workspaces (workspaces.ts), which keeps the queue and calls them.

import { AfError } from "./errors.ts";
import { JOINS_TURN } from "./workspaces.ts";
import { type QueuedMessage } from "@af/core";
import { composePrompt } from "./attachments.ts";
import { splitId } from "@af/core";
import type { Workspaces } from "./workspaces.ts";

/** Send now if the agent is free, else queue it for the end of its turn (or steer: send now regardless). */
export async function send(w: Workspaces, pane: string, body: string, files: string[], mode: "auto" | "queue" | "steer" = "auto") {
  const p = w.pane(pane);
  const text = composePrompt(body, files);
  if (!text) throw new AfError("empty", "nothing to send");
  // an agent that exited (its process is gone, a shell is what is left): a message starts it again, on the
  // conversation it had, and goes out when it is up (as a sleeping agent does)
  if (!p.agent && !w.asleep[pane]) {
    if (!w.last[pane]) throw new AfError("no_agent", `pane ${pane} has no agent to prompt`);
    const item: QueuedMessage = { id: Math.random().toString(36).slice(2, 10), body: body.trim(), files, at: w.now() };
    (w.queue[pane] ??= []).push(item);
    w.saveQueue();
    void w.resumeExited(pane).catch((e) => w.opts.notify?.("error", `resume:${pane}`, `could not start ${w.last[pane]?.agent ?? "the agent"} in ${pane} again`, (e as Error).message));
    return { queued: item, waking: true };
  }
  if (!p.agent) throw new AfError("no_agent", `pane ${pane} has no agent to prompt`);
  const waiting = w.queue[pane]?.length ?? 0;
  const busy = w.busy(p) || waiting > 0;
  if (mode === "steer" && w.busy(p)) return { sent: text, ...(await w.steerNow(pane, text)) };
  // codex takes text typed during its turn into that turn (it submits at the next tool call): type it in now,
  // which is what the user gets typing in codex itself. Behind queued messages it keeps its place in line.
  if (mode === "auto" && busy && waiting === 0 && JOINS_TURN[p.agent]) {
    const typed = await w.prompt(pane, text, true).then(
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
    const item: QueuedMessage = { id: Math.random().toString(36).slice(2, 10), body: body.trim(), files, at: w.now() };
    (w.queue[pane] ??= []).push(item);
    w.saveQueue();
    if (p.asleep) void w.drainQueues();
    return { queued: item, ...(p.asleep ? { waking: true } : {}) };
  }
  await w.prompt(pane, text, true);
  return { sent: text };
}

/** Send a queued message now, into the agent's current turn. */
export async function steer(w: Workspaces, pane: string, id: string) {
  const list = w.queue[pane] ?? [];
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) throw new AfError("not_queued", "that message is not in the queue any more", 404);
  const item = list[i]!;
  const text = composePrompt(item.body, item.files);
  const p = w.pane(pane);
  // throws (and keeps it queued) if the agent is asking something
  const r = w.busy(p) ? await w.steerNow(pane, text) : (await w.prompt(pane, text, true), { sentNow: true });
  list.splice(i, 1);
  w.saveQueue();
  return { sent: text, ...r };
}

/** Mark a queued message as sent on a channel between two agents (channels.ts). */
export function tagQueued(w: Workspaces, pane: string, id: string, tag: { channel: string; from: string }) {
  const q = (w.queue[w.canonId(pane)] ?? []).find((x) => x.id === id);
  if (!q) return;
  Object.assign(q, tag);
  w.saveQueue();
}

/** Take a message out of the queue (to delete it, or to edit it in the composer). */
export function unqueue(w: Workspaces, pane: string, id: string) {
  const list = w.queue[pane] ?? [];
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) throw new AfError("not_queued", "that message is not in the queue any more", 404);
  const [item] = list.splice(i, 1);
  w.saveQueue();
  return item!;
}

/** Deliver the next queued message to each agent that has finished its turn. */
export async function drainQueues(w: Workspaces) {
  for (const [pane, list] of Object.entries(w.queue)) {
    if (!list.length || w.draining.has(pane)) continue;
    const p = w.model.panes.find((x) => x.id === pane);
    if (!p) {
      // the pane is gone (not just out of sight on a disconnected machine): its queue has no one to go to
      const m = w.machines.get(w.primaryOf(splitId(pane).machine));
      if (m && w.io(m).backend && m.lastPoll > 0 && m.failedPolls === 0) {
        delete w.queue[pane];
        w.saveQueue();
      }
      continue;
    }
    if (!p.agent || w.busy(p) || w.held.has(pane)) continue;
    // after a delivery (or a failed try), wait until the agent has taken it up (its status changed since), or 30 s
    const last = Math.max(w.queueSentAt.get(pane) ?? 0, w.promptedAt.get(pane) ?? 0);
    if (last && Date.now() - last < 30_000 && !(p.statusAt && Date.parse(p.statusAt) >= last && p.agentStatus !== "unknown")) continue;
    w.draining.add(pane);
    try {
      const item = list[0]!;
      await w.prompt(pane, composePrompt(item.body, item.files));
      w.queueSentAt.set(pane, Date.now());
      if (w.queue[pane]?.[0]?.id === item.id) w.queue[pane]!.shift();
      w.saveQueue();
    } catch (e) {
      // asking something, or unreachable: try again later (the user typing to it: as soon as they stop)
      if ((e as AfError).code !== "user_typing") w.queueSentAt.set(pane, Date.now());
      if (!["agent_asking", "user_typing", "held"].includes((e as AfError).code)) w.opts.notify?.("warn", `queue:${pane}`, `A queued message for ${pane} could not be sent yet`, (e as Error).message);
    } finally {
      w.draining.delete(pane);
    }
  }
}
