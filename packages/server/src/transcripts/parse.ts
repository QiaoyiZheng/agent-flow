// The transcript parsers, one file per agent under parse/. See parse/common.ts.

import type { ChatOp } from "@af/core";
import { adapterFor, adapterOf } from "../agents-kit/index.ts";
import { parseClaude } from "./parse/claude.ts";
import { parseCodex } from "./parse/codex.ts";
import type { Agent, ParseCtx } from "./parse/common.ts";
import { parseOmp } from "./parse/omp.ts";
import { parseGemini } from "./parse/gemini.ts";

export { diffLines, hunksToPatch, partsOf } from "./parse/common.ts";
export type { Agent, ParseCtx } from "./parse/common.ts";
export { parseClaude, parseCodex, parseGemini, parseOmp };

/**
 * Each agent's parser, from its adapter (agents-kit/). Asked for when used, never while modules load: the adapters
 * import the transcript code, so the registry is not ready while this file is being evaluated.
 */
export const parserOf = (agent: Agent): ((line: any, ctx: ParseCtx) => ChatOp[]) => adapterFor(agent).parse;
export const isAgent = (a: string | undefined): a is Agent => !!adapterOf(a);
