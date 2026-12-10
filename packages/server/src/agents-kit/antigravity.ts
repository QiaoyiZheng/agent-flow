// Antigravity CLI: the command is `agy` (checked on 1.5.27).
//   screen   ──── / "> text" / ──── / footer: "? for shortcuts" when idle, "esc to cancel" during a turn (and while
//            its "/" list is open); a spinner line ("⣽  Generating...") above the box while it works
//   keys     Esc stops the turn; Ctrl+U clears the box; Ctrl+C twice exits (also with text in the box: the first
//            one only arms "press ctrl+c again to exit")
//   files    <home>/.gemini/antigravity-cli: brain/<conversation>/.system_generated/logs/transcript_full.jsonl,
//            history.jsonl (one line per message sent: workspace, conversationId, timestamp)
//   resume   agy --conversation=<id>

import { basename } from "node:path";
import { AfError } from "../errors.ts";
import { sq } from "../remote.ts";
import type { TranscriptFS } from "../transcripts/files.ts";
import { parseAntigravity } from "../transcripts/parse/antigravity.ts";
import type { Locate } from "../transcripts/resolve.ts";
import { UUID, bottom, plain } from "./screen.ts";
import type { AgentAdapter } from "./types.ts";

const RULE = /^─{8,}$/;
const BOX_LINE = /^>(?:\s(.*))?$/;

const roots = new WeakMap<TranscriptFS, Promise<string>>();
/** Where agy keeps its files on the machine `fs` reads. */
function rootOf(fs: TranscriptFS) {
  let r = roots.get(fs);
  if (!r) roots.set(fs, (r = fs.sh('printf %s "$HOME/.gemini/antigravity-cli"').then((s) => s.trim())));
  return r;
}
export const antigravityTranscript = (root: string, id: string) => `${root}/brain/${id}/.system_generated/logs/transcript_full.jsonl`;

/** "[[dd-]hh:]mm:ss" (ps etime) in seconds. */
const etime = (s: string) => {
  const m = s.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  return m ? Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : undefined;
};

/**
 * The conversation a pane's agy shows. agy reports nothing while it runs, so: the conversation of the last message
 * sent from the pane's folder since this process started (history.jsonl; also right after /clear or /new), else the
 * one it was started on (--conversation), else what agent-flow knew. A fresh agy has none until its first message.
 */
export const locateAntigravity: Locate = async (fs, { agent, pane, knownSession, knownPath, argv, pids, inactive }) => {
  const root = await rootOf(fs);
  const found = (path: string) => ({ source: { agent, path, how: "session" as const } });
  const pending = { source: { agent, path: "", how: "session" as const, pending: true } };
  const byId = async (id: string | undefined) => (id && UUID.test(id) && (await fs.exists(antigravityTranscript(root, id))) ? antigravityTranscript(root, id) : undefined);
  const mine = (path: string | undefined) => (path?.includes("/.gemini/antigravity-cli/") ? path : undefined);
  if (inactive) {
    const path = (mine(knownPath) && (await fs.exists(knownPath!)) ? knownPath : undefined) ?? (await byId(knownSession)) ?? (await byId(pane.session?.kind === "id" ? pane.session.value : undefined));
    return path ? found(path) : { reason: `${agent} conversation could not be located` };
  }
  const procs = pids ? await pids().catch(() => [] as number[]) : [];
  const args = (await argv().catch(() => [] as string[][])).flat();
  // when this agy started, by that machine's clock
  let started: number | undefined;
  if (procs.length) {
    const out = (await fs.sh(`ps -o etime= -p ${procs.map((p) => Math.floor(p)).join(",")} 2>/dev/null | tail -n 1; date +%s`).catch(() => "")).trim().split("\n");
    const run = etime(out[0] ?? "");
    const now = Number(out.at(-1));
    if (run !== undefined && now > 0) started = (now - run) * 1000;
  }
  const cwd = JSON.stringify(pane.cwd).slice(1, -1);
  const lines = (await fs.sh(`grep -F ${sq(`"workspace":"${cwd}"`)} ${sq(`${root}/history.jsonl`)} 2>/dev/null | tail -n 30`).catch(() => "")).split("\n");
  let latest: { id: string; at: number } | undefined;
  for (const l of lines) {
    try {
      const r = JSON.parse(l);
      if (typeof r.conversationId === "string" && Number(r.timestamp) > (latest?.at ?? 0)) latest = { id: r.conversationId, at: Number(r.timestamp) };
    } catch {}
  }
  if (latest && started !== undefined && latest.at >= started - 5000) {
    const path = await byId(latest.id);
    return path ? found(path) : pending;
  }
  const i = args.findIndex((a) => /^(--conversation|--resume|-r)(=|$)/.test(a));
  const asked = i < 0 ? undefined : args[i]!.includes("=") ? args[i]!.split("=")[1] : args[i + 1];
  const resumed = await byId(asked);
  if (resumed) return found(resumed);
  if (started !== undefined) return pending; // a fresh one: its conversation comes with its first message
  const known = (mine(knownPath) && (await fs.exists(knownPath!)) ? knownPath : undefined) ?? (await byId(knownSession));
  if (known) return found(known);
  const guess = await byId(latest?.id);
  return guess ? { source: { agent, path: guess, how: "folder" } } : { reason: "no antigravity conversation for this folder yet" };
};

export const antigravity: AgentAdapter = {
  kind: "antigravity",
  bin: "agy",
  plainArgs: (extra) => [...extra],
  // agy has no flag that adds to its system prompt: teams type the protocol as its first message
  protocolVia: "first-message",
  protocolArgs: (_role, _protocolFile, extra) => [...extra],

  options: {
    value: ["--add-dir", "--agent", "--conversation", "--effort", "-i", "--prompt-interactive", "--input-format", "--json-schema", "--log-file", "--mode", "--model", "--output-format", "-p", "--print", "--print-timeout", "--project", "--prompt", "-r", "--resume", "--settings"],
    drop: ["-c", "--continue", "--conversation", "-r", "--resume", "-i", "--prompt-interactive", "-p", "--print", "--prompt", "--new-project"],
  },
  resumeArgs: (kept, session) => (session.id ? [...kept, `--conversation=${session.id}`] : undefined),
  sessionOf: ({ source, reported }) => {
    const id = source?.path.match(new RegExp(`/brain/(${UUID.source})/`, "i"))?.[1] ?? (reported?.kind === "id" && UUID.test(reported.value) ? reported.value : undefined);
    return id ? { id, path: source?.path } : undefined;
  },
  isProcess: (argv) => basename(argv[0] ?? "") === "agy",

  controls: {
    interrupt: [{ keys: ["esc"] }],
    // its rewind is not driven by agent-flow yet
    rewind: [],
    clear: [{ clearBox: true }],
    exit: [{ clearBox: true }, { keys: ["ctrl+c"] }, { wait: 300 }, { keys: ["ctrl+c"] }],
  },
  clearBox: { keys: ["ctrl+u"], perLine: true },
  rewindHint: "",

  homeMarker: ".gemini/antigravity-cli/",
  locate: locateAntigravity,
  parse: parseAntigravity,
  fork: async () => {
    throw new AfError("unsupported", "forking an Antigravity conversation is not supported yet (its conversation is a database, not one file)");
  },
  slashCommands: async () => [],

  // the footer says "esc to cancel" during a turn, but also while its "/" list is open: the spinner line tells
  working: (lines) => {
    const tail = bottom(lines, 8);
    return tail.some((l) => /^esc to cancel\b/.test(l.trim())) && tail.some((l) => /^[⠀-⣿]\s+\S/.test(l));
  },
  // "> text" right under a rule; its placeholder is gray
  inputText: (lines) => {
    const rows = lines.map(plain);
    for (let i = rows.length - 1; i >= Math.max(1, rows.length - 25); i--) {
      const m = rows[i]!.replace(/\s+$/, "").match(BOX_LINE);
      if (!m || !RULE.test(rows[i - 1]!.trim())) continue;
      const after = lines[i]!.slice(lines[i]!.indexOf(">") + 1);
      if (/^(?:\x1b\[0m|\s)*\x1b\[90m/.test(after)) return "";
      const more: string[] = [];
      for (let j = i + 1; j < rows.length && !RULE.test(rows[j]!.trim()); j++) more.push(rows[j]!.trim());
      return [(m[1] ?? "").trim(), ...more].join("\n").trim();
    }
    return undefined;
  },
};
