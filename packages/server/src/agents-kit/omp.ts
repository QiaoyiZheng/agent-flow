import { basename } from "node:path";
import { bottom, fromBottom, plain } from "./screen.ts";
import { parseOmp } from "../transcripts/parse/omp.ts";
import { BUILTIN, ompSkills, withBuiltins } from "../commands.ts";
import { forkByCopy, ompLeafMarker } from "../fork.ts";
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
  homeMarker: ".omp/",
  parse: parseOmp,
  // omp names sessions "<time>_<id>.jsonl". It resumes the branch that ends at the file's last entry: if the copy
  // would end on another branch (the user went back and re-asked before the fork point), a marker entry moves the
  // leaf to the fork point's parent
  fork: ({ fs, source, before, newId }) =>
    forkByCopy(fs, source, before, newId, {
      name: (id) => `${new Date().toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`,
      resume: (_id, path) => [`--resume=${path}`],
      tail: async () => (before !== undefined ? ompLeafMarker(fs, source.path, before) : undefined),
    }),
  // skills: SKILL.md files in the folders it discovers, invoked as /skill:name
  slashCommands: async ({ fs, cwd }) => withBuiltins(BUILTIN.omp, await ompSkills(fs, cwd)),
  rewindHint: "↑/↓ to the point to go back to, Enter to rewind, Esc to cancel.",

  // a spinner and "Working" in its status line or its box's edge
  working: (lines) => bottom(lines, 14).some((l) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\S/.test(l) || /\bWorking\.\.\./.test(l)),
  // "╰─ " + text, plus a dim gray completion hint after the cursor, which is left out
  inputText: (lines) =>
    fromBottom(lines, (t, raw) => {
      if (!/^╰─(?:\s(.*))?$/.test(t)) return undefined;
      return plain(raw.slice(raw.indexOf("╰─") + 2).replace(/\x1b\[38;2;110;118;129m[^\x1b]*/g, "")).trim();
    }),
};
