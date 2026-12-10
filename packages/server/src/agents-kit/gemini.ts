import { basename, dirname } from "node:path";
import { geminiInputRows } from "../menu.ts";
import { UUID, bottom, plain } from "./screen.ts";
import { parseGemini } from "../transcripts/parse/gemini.ts";
import { BUILTIN, geminiCommands, geminiSkills } from "../commands.ts";
import { geminiFork } from "../fork.ts";
import { locateGemini } from "../transcripts/resolve.ts";
import type { AgentAdapter } from "./types.ts";

/** What gemini shows in its empty box (normal, shell mode, vim mode, voice mode). */
const PLACEHOLDER = /^(Type your message or \S.*|Type your shell command|Press '(Esc|i)' for (NORMAL|INSERT) mode\.)$/;

export const gemini: AgentAdapter = {
  kind: "gemini",
  // YOLO (the user's choice, 2026-11-11); Gemini allows it only as a flag, not in its settings file
  defaultArgs: ["--approval-mode=yolo"],
  // No --session-id: answering Gemini's folder-trust dialog restarts it with the same arguments, and with a fixed
  // session id that restart fails ("already exists") and Gemini exits. The conversation is found by folder.
  plainArgs: (extra) => [...extra],
  // Gemini CLI has no flag that adds to its system prompt (GEMINI_SYSTEM_MD replaces all of it, and goes stale with
  // every update), so the protocol is its first message: -i runs it and stays interactive, and "@<file>" is Gemini's
  // own way of putting a file's text into a message (the folder must be in its workspace).
  protocolArgs: (_role, protocolFile, extra) => ["--include-directories", dirname(protocolFile), "-i", `@${protocolFile} These are your agent-flow instructions for this whole session. Reply only: ready`, ...extra],
  // a protocol file passed with "@file" needs its folder in gemini's workspace, which makes it ask whether to trust
  // that folder (every member stopped there, 2026-11-04): teams type the protocol as its first message instead
  protocolVia: "first-message",

  options: {
    value: ["-m", "--model", "--approval-mode", "--include-directories", "-e", "--extensions", "--allowed-tools", "--allowed-mcp-server-names", "--output-format", "-i", "--prompt-interactive", "-p", "--prompt", "-r", "--resume", "--session-id", "--session-file"],
    // -i: the first message (a team's protocol): the conversation has it already
    drop: ["-i", "--prompt-interactive", "-p", "--prompt", "-r", "--resume", "--session-id", "--session-file", "--list-sessions"],
  },
  resumeArgs: (kept, session) => (session.id ? [...kept, "--resume", session.id] : undefined),
  // its id is in its file's first line
  sessionOf: ({ source, reported, head }) => {
    let id = reported?.kind === "id" && UUID.test(reported.value) ? reported.value : undefined;
    if (!id && head)
      try {
        const v = JSON.parse(head.split("\n")[0]!)?.sessionId;
        if (typeof v === "string" && UUID.test(v)) id = v;
      } catch {}
    return id ? { id, path: source?.path } : undefined;
  },
  // it runs through an interpreter (`node --import=… …/gemini.js …`)
  isProcess: (argv) => argv.slice(0, 3).some((a) => basename(a).startsWith("gemini")),

  controls: {
    interrupt: [{ keys: ["esc"] }],
    // Esc Esc also opens its rewind list, but during a turn the first Esc stops the turn instead: /rewind is typed
    rewind: [{ clearBox: true }, { text: "/rewind" }],
    clear: [{ clearBox: true }],
    // two Ctrl+C within 3 s on an empty box; during a turn the first one stops it
    exit: [{ clearBox: true }, { keys: ["ctrl+c"] }, { wait: 300 }, { keys: ["ctrl+c"] }],
  },
  // Ctrl+C clears typed text only while it is idle (during a turn it stops the turn): Ctrl+E (end of line), Ctrl+U
  // (delete to the start) and Backspace (onto the line above), once per line
  clearBox: { keys: ["ctrl+e", "ctrl+u", "backspace"], perLine: true },
  // (0.66) Enter while it works queues the message ("Queued (press ↑ to edit):") until the turn ends; no key sends it sooner
  steerNow: { waiting: /Queued \(press ↑ to edit\):/, keys: [] },
  submitCheck: true,
  homeMarker: ".gemini/",
  sessionInHead: true,
  // called when used: the transcript code imports this registry back, and may still be loading here
  locate: (fs, input) => locateGemini(fs, input),
  parse: parseGemini,
  fork: ({ fs, source, before, newId }) => geminiFork(fs, source, before, newId),
  // its custom commands and skills; it keeps a built-in's name for the built-in (the other one is renamed)
  slashCommands: async ({ fs, cwd }) => {
    const mine = [...(await geminiCommands(fs, cwd)), ...(await geminiSkills(fs, cwd))].filter((s) => !BUILTIN.gemini.some((b) => b.insert === s.insert));
    return [...BUILTIN.gemini, ...mine];
  },
  rewindHint: "↑/↓ to the message to go back to, Enter, then choose Rewind conversation. Esc to cancel.",

  // "(esc to cancel, 12s)" next to its spinner while it works
  working: (lines) => bottom(lines, 14).some((l) => /esc to cancel/i.test(l)),
  // " > " + text between ▄▄▄ and ▀▀▀ rows; its placeholder is drawn gray after the cursor
  inputText: (lines) => {
    const shown = lines.map((l) => plain(l).replace(/\u00a0/g, " ").replace(/\s+$/, ""));
    while (shown.length && !shown.at(-1)!.trim()) shown.pop();
    const rows = geminiInputRows(shown);
    if (!rows) return undefined;
    const first = rows[0]!.replace(/^ ?(?:[>!*]|\(r:\)) /, "");
    if (rows.length === 1 && PLACEHOLDER.test(first.trim())) return "";
    return [first, ...rows.slice(1)].map((l) => l.trim()).join("\n").trim();
  },
};
