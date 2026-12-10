
import { memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ChatBlock, ChatEntry, ChatMeta, ChatOp, ChatSource, Delivery, QueuedMessage } from "@af/core";
import { TOKEN, api, failed, fileUrl, notify, onChat, onReconnect, openIn, send, useSel } from "../store";
import { Terminal } from "../Terminal";
import { drawMermaid, onHighlighterReady, renderMarkdown } from "../markdown";
import { copyCodeClick, copyText } from "../copy";
import { basename } from "../view";
import { OpenButtons } from "../Viewers";
import { ATTACH_HEAD } from "./Entries";


export type Tool = Extract<ChatBlock, { kind: "tool" }>;

/** Same normalization as the server: compare texts without whitespace or markdown marks. */
export const norm = (t: string) => t.replace(/[\s*_`#>|$\\~•●⏺❯›⎿]+/g, "").toLowerCase();

/** A tiny per-pane store that outlives the component, so drafts and sent messages survive switching panes. */
export function paneStore<T>(initial: (pane: string) => T, persist?: (pane: string, v: T) => void) {
  const values = new Map<string, T>();
  const subs = new Map<string, Set<() => void>>();
  const get = (pane: string) => {
    if (!values.has(pane)) values.set(pane, initial(pane));
    return values.get(pane)!;
  };
  const update = (pane: string, fn: (v: T) => T) => {
    const v = fn(get(pane));
    values.set(pane, v);
    persist?.(pane, v);
    subs.get(pane)?.forEach((f) => f());
  };
  const use = (pane: string) => {
    const [, force] = useReducer((x: number) => x + 1, 0);
    useEffect(() => {
      const set = subs.get(pane) ?? new Set();
      subs.set(pane, set);
      set.add(force);
      return () => void set.delete(force);
    }, [pane]);
    return get(pane);
  };
  return { get, update, use };
}

export interface PendingFile {
  id: number;
  name: string;
  preview?: string;
  path?: string;
  error?: string;
}
export interface Draft {
  text: string;
  files: PendingFile[];
}
export const drafts = paneStore<Draft>(
  (pane) => ({ text: localStorage.getItem(`af-draft:${pane}`) ?? "", files: [] }),
  (pane, d) => (d.text ? localStorage.setItem(`af-draft:${pane}`, d.text) : localStorage.removeItem(`af-draft:${pane}`)),
);

export interface Outgoing {
  id: number;
  /** What the user typed. */
  body: string;
  files: string[];
  /** The full prompt sent to the agent (with the attachments line). */
  prompt: string;
  at: number;
  state: "sending" | "sent" | "failed";
  error?: string;
  /** Sent into the agent's running turn instead of waiting for it to end. */
  steer?: boolean;
}
export const outbox = paneStore<Outgoing[]>(() => []);
let outSeq = 0;
export const nextOutId = () => ++outSeq;

/** What the user sent from the message box, per pane, for ↑/↓ (slash commands too: the conversation has no user entry for those). */
export const sentLog = paneStore<{ text: string; at: number }[]>(
  (pane) => {
    try {
      return JSON.parse(localStorage.getItem(`af-sent:${pane}`) ?? "[]");
    } catch {
      return [];
    }
  },
  (pane, l) => localStorage.setItem(`af-sent:${pane}`, JSON.stringify(l.slice(-100))),
);

/**
 * The user's earlier messages to this agent, oldest first, each once (its latest time): those in its conversation
 * (typed in its terminal too, and its "!" shell commands) and those sent from the message box.
 */
export function messageHistory(entries: ChatEntry[], sent: { text: string; at: number }[]) {
  const all: { text: string; at: number }[] = [];
  let last = 0; // an entry without a time keeps its place after the one before it
  for (const e of entries) {
    const b = e.block;
    const text = b.kind === "user" ? (b.command ? `${b.command} ${b.text}` : b.text.replace(ATTACH_HEAD, "")) : b.kind === "tool" && b.name === "!" ? `!${b.input ?? b.summary}` : undefined;
    const t = entryTime(e.at);
    if (!Number.isNaN(t)) last = t;
    if (text?.trim()) all.push({ text: text.trim(), at: last });
  }
  all.push(...sent);
  all.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const k = all[i]!.text.replace(/\s+/g, " ");
    if (seen.has(k)) continue;
    seen.add(k);
    out.unshift(all[i]!.text);
  }
  return out;
}

/**
 * Going through earlier messages with ↑/↓, per pane: list (oldest first), at (how far back: 0 = the latest), and what
 * was in the box before (it comes back with ↓). Kept when the pane is left, and over a reload, so the draft is not lost.
 */
export interface HistoryNav {
  list: string[];
  at: number;
  typed: string;
}
export const navs = new Map<string, HistoryNav>();
export const shownOf = (n: HistoryNav) => n.list[n.list.length - 1 - n.at] ?? "";
export function setNav(pane: string, n: HistoryNav | undefined) {
  if (n) {
    navs.set(pane, n);
    localStorage.setItem(`af-hist:${pane}`, JSON.stringify({ typed: n.typed, shown: shownOf(n) }));
  } else {
    navs.delete(pane);
    localStorage.removeItem(`af-hist:${pane}`);
  }
}
/** The pane's history browsing, if the box still shows the message it went to (else it is over). */
export function navOf(pane: string, text: string, history: () => string[]): HistoryNav | undefined {
  let n = navs.get(pane);
  if (!n) {
    // after a reload: the list again, at the message the box shows
    try {
      const saved = JSON.parse(localStorage.getItem(`af-hist:${pane}`) ?? "null") as { typed: string; shown: string } | null;
      if (saved) {
        const list = history();
        const i = list.lastIndexOf(saved.shown);
        if (i >= 0) n = { list, at: list.length - 1 - i, typed: saved.typed };
      }
    } catch {}
  }
  if (n && shownOf(n) !== text) n = undefined; // the box was changed another way (edited, a message put back into it)
  if (!n) setNav(pane, undefined);
  else navs.set(pane, n);
  return n;
}

/** The top of the row the caret at `pos` is on, in a textarea (measured on a hidden copy of its text, wrapped alike). */
export function caretRowTop(el: HTMLTextAreaElement, pos: number) {
  const cs = getComputedStyle(el);
  const copy = document.createElement("div");
  const st = copy.style;
  for (const k of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant", "letterSpacing", "wordSpacing", "lineHeight", "textIndent", "textTransform", "tabSize", "wordBreak"] as const) st[k] = cs[k];
  const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  Object.assign(st, { position: "absolute", visibility: "hidden", top: "0", left: "-10000px", width: `${el.clientWidth - pad}px`, whiteSpace: "pre-wrap", overflowWrap: "break-word", padding: "0", border: "0", boxSizing: "content-box" });
  copy.textContent = el.value.slice(0, pos);
  // the rest of the text after it: a caret where a line wraps is on the row its next character is on
  const mark = document.createElement("span");
  mark.textContent = el.value.slice(pos) || ".";
  copy.append(mark);
  document.body.append(copy);
  const top = mark.offsetTop;
  copy.remove();
  return top;
}

/**
 * The command a message runs ("/model" in "/model sonnet"), or undefined: its first word starts with "/" and has no
 * other "/" in it. A path ("/models/x/data.csv, what is in it?") is an ordinary message.
 */
export const slashWord = (body: string) => body.trim().match(/^\/[^\s/]+(?=\s|$)/)?.[0];

/** auto: now if the agent is free; while it works, into agent-flow's queue for the end of its turn (codex: into the
 * running turn, as its own Enter does). steer: now, into the turn. */
export function sendOutgoing(pane: string, o: Outgoing, mode: "auto" | "steer" = o.steer ? "steer" : "auto") {
  outbox.update(pane, (list) => list.map((x) => (x.id === o.id ? { ...x, state: "sending", error: undefined } : x)));
  api<{ sent?: string; queued?: unknown }>("POST", "/prompt", { pane, text: o.body, attachments: o.files, mode })
    .then((r) =>
      r.queued || slashWord(o.body)
        ? outbox.update(pane, (list) => list.filter((x) => x.id !== o.id)) // the queue panel shows it; a command shows its own result
        : outbox.update(pane, (list) => list.map((x) => (x.id === o.id ? { ...x, state: "sent", prompt: r.sent ?? o.body, at: Date.now() } : x))),
    )
    .catch((e) => outbox.update(pane, (list) => list.map((x) => (x.id === o.id ? { ...x, state: "failed", error: e.message } : x))));
}

export const entryTime = (at: unknown) => (typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : NaN);

/** Entries plus an index so tool results can find their call. */
export class Log {
  entries: ChatEntry[] = [];
  private tools = new Map<string, Tool>();
  private early = new Map<string, Partial<Tool>>();
  meta: ChatMeta = {};
  /** Earlier conversation in front of what is here (results of its calls that arrived already apply to them). */
  prepend(ops: ChatOp[]) {
    const later = this.entries;
    this.entries = [];
    this.apply(ops.filter((o) => o.op !== "meta")); // the footer keeps the latest settings
    this.entries = [...this.entries, ...later];
  }
  apply(ops: ChatOp[]) {
    for (const o of ops) {
      if (o.op === "add") {
        const b = { ...o.entry.block } as ChatBlock;
        if (b.kind === "tool") {
          const r = this.early.get(b.id);
          if (r) Object.assign(b, r);
          this.tools.set(b.id, b);
        }
        this.entries.push({ ...o.entry, block: b });
      } else if (o.op === "result" || o.op === "update") {
        const set: Partial<Tool> = o.op === "result" ? { output: o.output, error: o.error, ...(o.images?.length ? { images: o.images } : {}), ...(o.background ? { background: true } : { done: true }) } : o.set;
        const t = this.tools.get(o.id);
        if (t) {
          // replace the object so memoized rows notice the change
          const next = { ...t, ...set };
          this.tools.set(o.id, next);
          const i = this.entries.findIndex((e) => e.block === t);
          if (i >= 0) this.entries[i] = { ...this.entries[i]!, block: next };
        } else this.early.set(o.id, { ...this.early.get(o.id), ...set });
      } else if (o.op === "meta") this.meta = { ...this.meta, ...o.meta };
      else if (o.op === "remove") {
        const gone = new Set(o.keys);
        this.entries = this.entries.filter((e) => !gone.has(e.key));
      }
    }
  }
}

export type Segment = { kind: "entry"; entry: ChatEntry } | { kind: "steps"; key: string; tools: Tool[] };

/** Consecutive tool calls become one folded "steps" group. */
export function segments(entries: ChatEntry[]): Segment[] {
  const out: Segment[] = [];
  for (const e of entries) {
    const last = out.at(-1);
    if (e.block.kind === "tool") {
      if (last?.kind === "steps") last.tools.push(e.block);
      else out.push({ kind: "steps", key: e.key, tools: [e.block] });
    } else out.push({ kind: "entry", entry: e });
  }
  return out;
}
