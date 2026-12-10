// Antigravity CLI (agy) transcripts: <home>/.gemini/antigravity-cli/brain/<conversation id>/.system_generated/logs/
// transcript_full.jsonl, one step per line (checked on agy 1.5.27):
//   USER_INPUT        content: "<USER_REQUEST>\n…\n</USER_REQUEST>\n<ADDITIONAL_METADATA>…" (what agy adds is left out)
//   PLANNER_RESPONSE  the model's step: thinking, content (its reply), tool_calls [{name, args}], model, token counts
//   GENERIC           the result of a tool call, in the order the calls were made (calls carry no id); status ERROR
//                     with `error` when it failed. Its content starts with "Created At: … / Completed At: …" lines.

import type { ChatOp } from "@af/core";
import { type ParseCtx, add, clip, oneLine, str, tool, userOrNotice } from "./common.ts";

const HEADER = /^(?:Created At: .*\n)?(?:Completed At: .*\n)?/;

/** One line for a tool call: the command, the file, or what agy says the call is for. */
function describe(name: string, args: any) {
  const a = args && typeof args === "object" ? args : {};
  if (name === "run_command" && a.CommandLine !== undefined) {
    const cmd = str(a.CommandLine);
    return { name: "Bash", summary: oneLine(cmd), input: cmd.length > 160 ? cmd : undefined };
  }
  const path = Object.entries(a).find(([k, v]) => typeof v === "string" && /^(Path|AbsolutePath|TargetFile|File|FilePath|DirectoryPath|SearchPath)$/i.test(k))?.[1] as string | undefined;
  if (path) return { name, summary: `${path}${a.StartLine ? ` @${a.StartLine}` : ""}` };
  if (a.Query !== undefined) return { name, summary: oneLine(str(a.Query)) };
  if (a.Url !== undefined) return { name, summary: str(a.Url) };
  if (a.toolSummary !== undefined) return { name, summary: oneLine(str(a.toolSummary)) };
  return undefined;
}

export function parseAntigravity(line: any, ctx: ParseCtx): ChatOp[] {
  if (!line || typeof line !== "object") return [];
  const state = (ctx.state ??= {});
  const pending: string[] = (state.pending ??= []);
  const at = typeof line.created_at === "string" ? line.created_at : undefined;
  switch (line.type) {
    case "USER_INPUT": {
      const content = str(line.content);
      const m = content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/);
      return add(ctx, userOrNotice(m ? m[1]! : content), at);
    }
    case "PLANNER_RESPONSE": {
      const ops: ChatOp[] = [];
      if (typeof line.model === "string") {
        const used = (Number(line.input_tokens) || 0) + (Number(line.cache_read_tokens) || 0);
        ops.push({ op: "meta", meta: { model: line.model, ...(used ? { contextTokens: used } : {}) } });
      }
      if (typeof line.thinking === "string" && line.thinking.trim()) ops.push(...add(ctx, { kind: "thinking", text: line.thinking.trim() }, at));
      if (typeof line.content === "string" && line.content.trim()) ops.push(...add(ctx, { kind: "text", text: line.content }, at));
      const calls = Array.isArray(line.tool_calls) ? line.tool_calls : [];
      calls.forEach((c: any, i: number) => {
        const id = `ag-${line.step_index ?? ctx.n}-${i}`;
        const name = str(c?.name) || "tool";
        const d = describe(name, c?.args);
        ops.push(...add(ctx, d ? { kind: "tool", id, done: false, ...d } : tool(id, name, c?.args), at));
        pending.push(id);
      });
      if (line.status === "CANCELED" && !calls.length) ops.push(...add(ctx, { kind: "notice", text: "interrupted" }, at));
      return ops;
    }
    case "GENERIC": {
      const id = pending.shift();
      if (!id) return [];
      const failed = line.status === "ERROR" || typeof line.error === "string";
      const body = str(line.content).replace(HEADER, "").replace(/^Command exited with code 0\.\n\n?/, "").replace(/^Command output:\n/, "").replace(/\r\n/g, "\n").trimEnd();
      return [{ op: "result", id, output: clip(body || (failed ? str(line.error) : "")), error: failed || /^Command exited with code [1-9]/.test(body) }];
    }
  }
  return [];
}
