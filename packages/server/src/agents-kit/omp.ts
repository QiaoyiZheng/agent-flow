import { basename } from "node:path";
import { fromBottom, plain } from "./screen.ts";
import { parseOmp } from "../transcripts/parse/omp.ts";
import type { AgentAdapter } from "./types.ts";

export const omp: AgentAdapter = {
  kind: "omp",
  plainArgs: (extra) => [...extra],
  protocolArgs: (_role, protocolFile, extra) => [`--append-system-prompt=${protocolFile}`, ...extra],

  options: {
    value: ["--model", "--provider", "--profile", "--session-dir", "--append-system-prompt", "--system-prompt", "--resume", "-r", "--export", "--max-time"],
    drop: ["--resume", "-r", "--continue", "-c", "--no-session", "--export", "--from-claude", "--from-codex", "--print", "-p"],
    files: ["--append-system-prompt"],
  },
  resumeArgs: (kept, session) => (session.path ? [...kept, `--resume=${session.path}`] : undefined),
  sessionOf: ({ source, reported }) => {
    const path = source?.path ?? (reported?.kind === "path" ? reported.value : undefined);
    return path ? { path } : undefined;
  },
  // it runs through an interpreter (`bun …/omp …`)
  isProcess: (argv) => argv.slice(0, 3).some((a) => basename(a).startsWith("omp")),

  controls: {
    interrupt: [{ keys: ["esc"] }],
    rewind: [{ clearBox: true }, { text: "/rewind" }],
    clear: [{ clearBox: true }],
    exit: [{ keys: ["ctrl+c"] }, { wait: 150 }, { keys: ["ctrl+d"] }],
  },
  // Enter while it works sends the message now (a running command moves to the background): no steerNow
  parse: parseOmp,
  rewindHint: "↑/↓ to the point to go back to, Enter to rewind, Esc to cancel.",

  // "╰─ " + text, plus a dim gray completion hint after the cursor, which is left out
  inputText: (lines) =>
    fromBottom(lines, (t, raw) => {
      if (!/^╰─(?:\s(.*))?$/.test(t)) return undefined;
      return plain(raw.slice(raw.indexOf("╰─") + 2).replace(/\x1b\[38;2;110;118;129m[^\x1b]*/g, "")).trim();
    }),
};
