import { AfError } from "../errors.ts";
import { sq } from "../remote.ts";
import { codexIdOf, type TranscriptFS } from "./files.ts";

export type CodexFork = (fs: TranscriptFS, path: string, threadId: string, before: number) => Promise<{ id: string; path: string } | undefined>;

export async function previousCodexTurn(fs: TranscriptFS, path: string, before: number) {
  const target = await fs.readFrom(path, before, 64 * 1024);
  const first = target?.data.toString().split("\n", 1)[0] ?? "";
  if (!/^\{.*"type"\s*:\s*"response_item".*"role"\s*:\s*"user"/.test(first)) {
    throw new AfError("bad_fork_point", "the fork point is not one of the user's messages");
  }
  const boundary = before ? await fs.readFrom(path, before - 1, 1) : undefined;
  if (boundary?.data[0] !== 10) throw new AfError("bad_fork_point", "the fork point must start a transcript line");
  let fragment = Buffer.alloc(0);
  let started = false;
  for (let end = before; end > 0; ) {
    const start = Math.max(0, end - 2 * 1024 * 1024);
    const chunk = await fs.readFrom(path, start, end - start);
    if (chunk?.data.length !== end - start) throw new AfError("fork_failed", "the conversation changed while preparing the fork");
    const bytes = Buffer.concat([chunk.data, fragment]);
    const lines = bytes.toString("utf8").split("\n");
    fragment = bytes.subarray(0, bytes.indexOf(10) < 0 ? bytes.length : bytes.indexOf(10));
    for (let index = lines.length - 1; index >= (start ? 1 : 0); index--) {
      const line = lines[index]!;
      if (!/"(?:task_started|task_complete|turn_aborted|response_item|session_meta)"/.test(line)) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const payload = record.payload;
      if (record.type === "event_msg" && payload?.type === "task_started") started = true;
      if (record.type === "event_msg" && ["task_complete", "turn_aborted"].includes(payload?.type) && typeof payload.turn_id === "string") return payload.turn_id as string;
      if (!started && record.type === "response_item" && payload?.type === "message" && payload.role === "user") {
        throw new AfError("fork_point_unsupported", "Codex forks at turn boundaries. Choose the first message in this turn.");
      }
      if (record.type === "session_meta" && payload?.history_base) throw new AfError("fork_point_unsupported", "this fork point needs an earlier Codex history file");
    }
    end = start;
  }
  return undefined;
}

export const forkCodexAt: CodexFork = async (fs, path, threadId, before) => {
  const lastTurnId = await previousCodexTurn(fs, path, before);
  if (!lastTurnId) return undefined;
  const requests = [
    { id: 1, method: "initialize", params: { clientInfo: { name: "agent-flow", version: "1" }, capabilities: { experimentalApi: true } } },
    { method: "initialized" },
    { id: 2, method: "thread/fork", params: { threadId, path, lastTurnId, excludeTurns: true } },
  ].map((message) => JSON.stringify(message));
  const command = [
    'dir=$(mktemp -d) || exit 1',
    'mkfifo "$dir/in" "$dir/out" || { rm -rf "$dir"; exit 1; }',
    'codex app-server --stdio <"$dir/in" >"$dir/out" 2>/dev/null & pid=$!',
    'trap \'kill "$pid" 2>/dev/null; rm -rf "$dir"\' EXIT',
    'trap \'exit 1\' HUP INT TERM',
    'exec 3>"$dir/in"',
    `printf '%s\\n' ${requests.map(sq).join(" ")} >&3`,
    `awk '/^\\{"id"[[:space:]]*:[[:space:]]*2[,}]/ { print; exit }' "$dir/out"`,
  ].join("\n");
  const output = await fs.sh(command, 30_000);
  let reply;
  try { reply = JSON.parse(output); } catch {}
  const thread = reply?.result?.thread;
  if (typeof thread?.id === "string" && typeof thread.path === "string" && codexIdOf(thread.path) === thread.id && await fs.exists(thread.path)) return { id: thread.id, path: thread.path };
  throw new AfError("fork_failed", reply?.error?.message ?? "Codex could not materialize the forked conversation");
};
