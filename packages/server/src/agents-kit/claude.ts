import { basename } from "node:path";
import { ESC_ESC, bottom, fromBottom } from "./screen.ts";
import { parseClaude } from "../transcripts/parse/claude.ts";
import { BUILTIN, claudeSkills, transcriptHead, withBuiltins } from "../commands.ts";
import { forkByCopy } from "../fork.ts";
import { locateClaude } from "../transcripts/resolve.ts";
import type { AgentAdapter } from "./types.ts";

export const claude: AgentAdapter = {
  kind: "claude",
  defaultArgs: ["--permission-mode", "auto"],
  // lets agent-flow find the transcript it renders (~/.claude/projects/*/<id>.jsonl)
  newSessionId: () => crypto.randomUUID(),
  plainArgs: (extra, config, session) => [...(session ? ["--session-id", session] : []), ...(config.claudeSettings ? ["--settings", config.claudeSettings] : []), ...extra],
  protocolArgs: (_role, protocolFile, extra, config, session) => ["--append-system-prompt-file", protocolFile, ...(session ? ["--session-id", session] : []), ...(config.claudeSettings ? ["--settings", config.claudeSettings] : []), ...extra],
  freshArgs: (kept, opts) => [...kept, ...(opts.session ? ["--session-id", opts.session] : []), ...(opts.claudeSettings && !kept.includes("--settings") ? ["--settings", opts.claudeSettings] : [])],

  options: {
    value: ["--settings", "--permission-mode", "--model", "--append-system-prompt", "--append-system-prompt-file", "--system-prompt", "--system-prompt-file", "--effort", "--fallback-model", "--agent", "--agents", "--setting-sources", "--output-format", "--input-format", "--name", "-n", "--debug-file", "--max-budget-usd", "--json-schema", "--plugin-dir", "--session-id", "--resume", "-r", "--from-pr"],
    many: ["--add-dir", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--mcp-config", "--betas", "--tools", "--file"],
    // a new or another conversation, or a one-shot run
    drop: ["--session-id", "--resume", "-r", "--continue", "-c", "--fork-session", "--from-pr", "--print", "-p"],
    files: ["--settings", "--append-system-prompt-file"],
  },
  resumeArgs: (kept, session) => (session.id ? [...kept, "--resume", session.id] : undefined),
  sessionOf: ({ source, fileId }) => (fileId ? { id: fileId, path: source!.path } : undefined),
  isProcess: (argv) => basename(argv[0] ?? "").startsWith("claude"),

  controls: {
    interrupt: [{ keys: ["esc"] }],
    // from an empty input: whatever is typed goes first, or Esc Esc would only clear it
    rewind: [{ clearBox: true }, ...ESC_ESC],
    clear: [{ clearBox: true }],
    // the first Ctrl+C clears the box (and arms "Press Ctrl-C again to exit"), the second exits.
    // Ctrl+D right after the first one does nothing (checked live), so it is not used here.
    exit: [{ keys: ["ctrl+c"] }, { wait: 300 }, { keys: ["ctrl+c"] }],
  },
  // Enter while it works queues the message ("ctrl+enter to send now" under the box); Ctrl+Enter sends it now
  steerNow: { waiting: /to send now/i, keys: ["ctrl+enter"] },
  backgroundTasks: true,
  schedules: true,
  takesBackOnEsc: true,
  // the hook is a file on this machine with this machine's af
  hookArgs: (config) => (config.claudeSettings ? ["--settings", config.claudeSettings] : []),

  homeMarker: ".claude/",
  // called when used: the transcript code imports this registry back, and may still be loading here
  locate: (fs, input) => locateClaude(fs, input),
  menuFromTranscript: true,
  parse: parseClaude,
  fork: ({ fs, source, before, newId }) => forkByCopy(fs, source, before, newId, { name: (id) => `${id}.jsonl`, resume: (id) => ["--resume", id] }),
  // skills: `skill_listing` attachments in its transcript (includes plugin skills)
  slashCommands: async ({ fs, transcript }) => withBuiltins(BUILTIN.claude, transcript ? claudeSkills(await transcriptHead(fs, transcript)) : []),
  rewindHint: "Pick the message to go back to, then choose Restore conversation.",

  // its title starts with a spinner while it works (braille up to 2.1.227, half-circles since); under its box it
  // says "esc to interrupt", or its activity line runs ("✻ Cooking… (3s · …)")
  working: (lines, title) => /^[\u2800-\u28FF\u25D0-\u25D3] /.test(title ?? "") || bottom(lines, 12).some((l) => /^\s*[⏸⏵].*esc to interrupt(?:\s|·|$)/.test(l) || /^\s*[*·✢✳✶✻✽]\s+\S.*…(?:\s+\(\d+[smh](?:\s|·)|\s*$)/.test(l)),
  // "❯" + no-break space + text
  inputText: (lines) => fromBottom(lines, (t) => t.match(/^❯\u00a0(.*)$/)?.[1]?.trim()),
};
