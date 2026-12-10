import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { ESC_ESC, UUID, bottom, fromBottom } from "./screen.ts";
import { parseCodex } from "../transcripts/parse/codex.ts";
import { BUILTIN, codexSkills, transcriptHead, withBuiltins } from "../commands.ts";
import { codexForkPlan } from "../fork.ts";
import { codexHead, locateCodex } from "../transcripts/resolve.ts";
import type { AgentAdapter, Role } from "./types.ts";

const TOML_LITERAL_FENCE = "'".repeat(3);

/** The codex profile for `codex -p agent-flow-<role>`: the protocol as its developer instructions. */
export function codexProfileToml(role: Role, text: string) {
  const name = `agent-flow-${role}`;
  if (text.includes(TOML_LITERAL_FENCE)) throw new Error(`the ${role} protocol must not contain ${TOML_LITERAL_FENCE}; it is embedded as a TOML literal string`);
  const toml = [
    `# Written by agent-flow for agents it starts with \`codex -p ${name}\`. Safe to delete.`,
    "check_for_update_on_startup = false",
    `developer_instructions = ${TOML_LITERAL_FENCE}`,
    `${text}${TOML_LITERAL_FENCE}`,
    "",
  ].join("\n");
  return { name, file: `${name}.config.toml`, toml };
}

/** codex reads $CODEX_HOME/<name>.config.toml for `-p <name>`. Writes agent-flow-<role>.config.toml and returns <name>. */
export function writeCodexProfile(role: Role, protocolFile: string, codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex")) {
  const p = codexProfileToml(role, readFileSync(protocolFile, "utf8"));
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, p.file), p.toml);
  return p.name;
}

export const codex: AgentAdapter = {
  kind: "codex",
  // YOLO (the user's choice, 2026-11-11): no approval prompt, and no sandbox either, so af reaches the server's socket
  defaultArgs: ["--dangerously-bypass-approvals-and-sandbox"],
  // network_access: the af CLI talks to the server over a Unix socket, which codex's sandbox blocks otherwise
  plainArgs: (extra) => ["-c", "check_for_update_on_startup=false", "--no-alt-screen", "-c", "sandbox_workspace_write.network_access=true", ...extra],
  // --no-alt-screen: in the alternate screen the terminal keeps no scrollback, so the UI could not scroll codex back
  // profile: already written where codex runs (another machine: see codexProfileToml)
  protocolArgs: (role, protocolFile, extra, _config, _session, profile) => ["-p", profile ?? writeCodexProfile(role, protocolFile), "--no-alt-screen", "-c", "sandbox_workspace_write.network_access=true", ...extra],
  remoteProfile: (role, text) => {
    const p = codexProfileToml(role, text);
    return { name: p.name, path: `.codex/${p.file}`, content: p.toml };
  },

  options: {
    value: ["-c", "--config", "-m", "--model", "-s", "--sandbox", "-a", "--ask-for-approval", "-p", "--profile", "-C", "--cd", "--add-dir", "--enable", "--disable", "--local-provider", "--remote", "--remote-auth-token-env"],
    many: ["-i", "--image"],
    drop: ["-i", "--image", "--last", "--all"],
  },
  // started again by agent-flow, nobody may be there to answer its "update available" question
  resumeArgs: (kept, session) => (session.id ? ["resume", ...(kept.includes("check_for_update_on_startup=false") ? [] : ["-c", "check_for_update_on_startup=false"]), ...kept, session.id] : undefined),
  sessionOf: ({ source, fileId, reported }) => {
    // the file shown first: codex 0.172 runs all its TUIs' conversations in one background service, and the
    // backend's hook reports each of them (auto-review's too) as the pane that started that service
    const id = fileId ?? (reported?.kind === "id" && UUID.test(reported.value) ? reported.value : undefined);
    return id ? { id, path: source?.path } : undefined;
  },
  isProcess: (argv) => basename(argv[0] ?? "") === "codex",

  controls: {
    interrupt: [{ keys: ["esc"] }],
    rewind: [{ clearBox: true }, ...ESC_ESC],
    clear: [{ clearBox: true }],
    exit: [{ keys: ["ctrl+c"] }, { wait: 150 }, { keys: ["ctrl+d"] }],
  },
  // while a tool call runs it holds the message; Esc then sends it now. Esc with nothing held stops the turn, so it
  // is pressed only while that line is on screen.
  steerNow: { waiting: /Messages to be submitted after next tool call/i, keys: ["esc"] },
  homeMarker: ".codex/",
  // called when used: the transcript code imports this registry back, and may still be loading here
  locate: (fs, input) => locateCodex(fs, input),
  // a rollout starts with session_meta; a subagent's (auto-review) is not a conversation to show
  validTranscript: async (fs, path) => {
    const head = await codexHead(fs, path);
    return !!head && !head.subagent;
  },
  parse: parseCodex,
  fork: ({ fs, source, before, extra, codexFork }) => codexForkPlan(fs, source, before, extra, codexFork),
  // skills: the "### Available skills" catalog in its session's instructions, invoked as $name
  slashCommands: async ({ fs, transcript }) => withBuiltins(BUILTIN.codex, transcript ? codexSkills(await transcriptHead(fs, transcript)) : []),
  rewindHint: "↑/↓ to the message to go back to, Enter to revert to it, Esc to cancel.",

  // a spinner in its title, or its status line with the running timer: "• Working (12s • esc to interrupt)"
  working: (lines, title) => /(?:^| )[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?: |$)/.test(title ?? "") || bottom(lines, 14).some((l) => /\((?:\d+[hm] )*\d+s(?: • [^)]*? to interrupt)?\)/.test(l) && !/^\s*›/.test(l)),
  // "›" + text; its placeholder ("Ask Codex to do anything", examples) is drawn dim
  inputText: (lines) =>
    fromBottom(lines, (t, raw) => {
      const m = t.match(/^›(?:\s(.*))?$/);
      if (!m) return undefined;
      const after = raw.slice(raw.indexOf("›") + 1);
      const lead = after.match(/^(?:\x1b\[[0-9;?]*[A-Za-z]|\s)*/)?.[0] ?? "";
      if (/\x1b\[(?:0;)?2m/.test(lead)) return "";
      return (m[1] ?? "").trim();
    }),
};
