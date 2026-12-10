// The registry of agent adapters. Read it inside functions only, never at a module's top level: the adapters import
// server code (transcripts, fork, commands) that imports this file back, so it may still be loading then.
// To support a new agent: write agents-kit/<kind>.ts (an AgentAdapter), add it
// here, and add its kind to AGENT_KINDS in @af/core.

import type { AgentKind } from "@af/core";
import { antigravity } from "./antigravity.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { gemini } from "./gemini.ts";
import { omp } from "./omp.ts";
import type { AgentAdapter } from "./types.ts";

export * from "./types.ts";
export { codexProfileToml, writeCodexProfile } from "./codex.ts";

const ADAPTERS = new Map<string, AgentAdapter>([claude, codex, omp, antigravity, gemini].map((a) => [a.kind, a]));

/** The adapter of an agent kind; undefined for a kind agent-flow does not drive (a shell, an agent it only sees). */
export const adapterOf = (kind: string | undefined): AgentAdapter | undefined => (kind ? ADAPTERS.get(kind) : undefined);

/** The adapter of a kind agent-flow starts itself. */
export function adapterFor(kind: AgentKind): AgentAdapter {
  const a = ADAPTERS.get(kind);
  if (!a) throw new Error(`no adapter for agent kind ${kind}`);
  return a;
}

export const adapters = (): AgentAdapter[] => [...ADAPTERS.values()];
