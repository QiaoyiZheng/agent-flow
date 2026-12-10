// How each agent kind is launched with the agent-flow protocol injected. Flags come from the step-0 spikes
// (spikes/s2s3-agents/RESULT.md); docs/design.md section 9 explains each one.

import { CLAUDE_HOOK_EVENTS, claudeHookCommand } from "./hooks.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentKind } from "@af/core";
import { type AgentConfig, type Role, adapterFor, adapters } from "./agents-kit/index.ts";

export type { AgentConfig, Role } from "./agents-kit/index.ts";
export { codexProfileToml, writeCodexProfile } from "./agents-kit/index.ts";

/**
 * claude settings that add one SessionStart hook: it tells agent-flow which conversation file the agent
 * writes, at startup and again after /clear or a resume. Merged with the user's own settings by claude.
 */
export function writeClaudeSettings(home: string, sock: string, af: string) {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const file = join(home, "claude-settings.json");
  // (sessions started before 2026-12-10 run `af hook claude-session` at SessionStart: the CLI still has it)
  void q;
  void af;
  const command = claudeHookCommand(sock);
  writeFileSync(file, JSON.stringify({ hooks: Object.fromEntries(CLAUDE_HOOK_EVENTS.map((e) => [e, [{ hooks: [{ type: "command", command, timeout: 10 }] }]])) }, null, 2));
  return file;
}

export const newSessionId = (kind: AgentKind) => adapterFor(kind).newSessionId?.();
export const configForHost = (config: AgentConfig, local: boolean) => local ? config : { ...config, claudeSettings: undefined };

/**
 * Flags for a plain session that works on its own: a mode-1 member (af task). No protocol: it is an ordinary
 * session that gets its task as the first message. The user's extra flags apply (claude auto mode, gemini YOLO),
 * since nobody watches it approve each step.
 */
export function plainArgs(kind: AgentKind, config: AgentConfig, session?: string): string[] {
  return adapterFor(kind).plainArgs(config.args[kind] ?? [], config, session);
}

/** Each agent's default flags (its adapter's). Override in ~/.agent-flow/config.json: {"args": {"codex": []}}. */
export const DEFAULT_CONFIG: AgentConfig = {
  // read when used, not while modules load (the registry may not be ready then)
  get args() {
    return Object.fromEntries(adapters().filter((a) => a.defaultArgs).map((a) => [a.kind, a.defaultArgs!]));
  },
};

export function loadConfig(home: string): AgentConfig {
  const f = join(home, "config.json");
  if (!existsSync(f)) return DEFAULT_CONFIG;
  const user = JSON.parse(readFileSync(f, "utf8")) as Partial<AgentConfig>;
  return { args: { ...DEFAULT_CONFIG.args, ...(user.args ?? {}) } };
}

/**
 * Flags that start `kind` with the protocol injected (each adapter's protocolArgs says how). The protocol text never
 * goes on the command line: the command is typed into a shell, and macOS caps a typed line at 1024 bytes.
 */
export function launchArgs(kind: AgentKind, role: Role, protocolFile: string, config: AgentConfig, session?: string, codexProfile?: string): string[] {
  return adapterFor(kind).protocolArgs(role, protocolFile, config.args[kind] ?? [], config, session, codexProfile);
}
