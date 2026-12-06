import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatOp, HPane } from "@af/core";
import { parseClaude, parseCodex, parseOmp } from "../src/transcripts/parse.ts";
import { LocalFS, SshFS, type TranscriptFS, TranscriptTail, chatImage, claudeTitle, codexHead, codexIdOf, codexTitleName, idsNamed, matchByScreen, parseCodexStart, resolveTranscript, screenSnippets, sessionAgent } from "../src/transcripts/index.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "af-tr-")));
  dirs.push(d);
  return d;
};

const run = (parse: (l: any, c: { n: number }) => ChatOp[], lines: any[]) => {
  const ctx = { n: 0 };
  return lines.flatMap((l) => parse(l, ctx));
};
const blocks = (ops: ChatOp[]) => ops.flatMap((o) => (o.op === "add" ? [o.entry.block] : []));

describe("claude transcript", () => {
  const lines = [
    { type: "user", message: { role: "user", content: "Prove that $a^2+b^2=c^2$ <system-reminder>ignore me</system-reminder>" }, timestamp: "t1" },
    { type: "user", isMeta: true, message: { role: "user", content: "Caveat: injected" } },
    { type: "user", message: { role: "user", content: "<command-name>/model</command-name>\n<command-args>opus</command-args>" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "x" }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "## Proof\n$$c^2 = a^2 + b^2$$" }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -la", description: "list" } }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a\nb", is_error: false }] } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: "/r/calc.js", old_string: "a - b", new_string: "a + b" } }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "failed" }], is_error: true }] } },
    { type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "subagent chatter" }] } },
    { type: "attachment", foo: 1 },
    { type: "user", message: { role: "user", content: "[agent-flow] New message m3 from lead. Run: af inbox" } },
  ];

  test("text, tools, results and notices; injected and sidechain lines skipped", () => {
    const ops = run(parseClaude, lines);
    expect(blocks(ops)).toEqual([
      { kind: "user", text: "Prove that $a^2+b^2=c^2$" },
      { kind: "notice", text: "/model opus" },
      { kind: "text", text: "## Proof\n$$c^2 = a^2 + b^2$$" },
      { kind: "tool", id: "t1", name: "Bash", done: false, summary: "ls -la", input: undefined },
      { kind: "tool", id: "t2", name: "Edit", done: false, summary: "/r/calc.js", edit: { path: "/r/calc.js", before: "a - b", after: "a + b" } },
      { kind: "notice", text: "[agent-flow] New message m3 from lead. Run: af inbox" },
    ]);
    expect(ops.filter((o) => o.op === "result")).toEqual([
      { op: "result", id: "t1", output: "a\nb", error: false },
      { op: "result", id: "t2", output: "failed", error: true },
    ]);
  });
});

describe("claude: messages sent while the agent works", () => {
  test("a queued_command attachment is the user's message; a later plain copy is not shown twice", () => {
    const q = "第二条：这条是在你忙的时候发的";
    const ops = run(parseClaude, [
      { type: "queue-operation", operation: "enqueue", content: q },
      { type: "attachment", attachment: { type: "queued_command", prompt: q, commandMode: "prompt", origin: { kind: "human" }, timestamp: "t9" }, timestamp: "t9" },
      { type: "attachment", attachment: { type: "queued_command", prompt: "from a task", commandMode: "prompt", origin: { kind: "task" } } },
      { type: "attachment", attachment: { type: "hook_success" } },
      { type: "user", message: { role: "user", content: q } },
      { type: "user", message: { role: "user", content: q } },
    ]);
    expect(blocks(ops)).toEqual([{ kind: "user", text: q }, { kind: "user", text: q }]); // the queued one, then a genuine second send
    expect(ops[0]).toMatchObject({ op: "add", entry: { at: "t9" } });
  });
});

describe("codex transcript", () => {
  test("assistant text, exec commands unwrapped, outputs unwrapped, injected user text skipped", () => {
    const ops = run(parseCodex, [
      { type: "session_meta", payload: {} },
      { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "# protocol" }] } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions\n..." }] } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "fix the bug" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reading the task.\n" }] } },
      { type: "response_item", payload: { type: "custom_tool_call", call_id: "c1", name: "exec", input: 'text(await tools.exec_command({cmd:"af inbox",workdir:"/w"}));\n' } },
      {
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "c1", output: [{ type: "input_text", text: "Script completed\nOutput:\n" }, { type: "input_text", text: '{"exit_code":0,"output":"--- m12 from lead ---"}' }] },
      },
      { type: "response_item", payload: { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: "*** Begin Patch\n*** Update File: calc.js\n@@\n-a\n+b\n*** End Patch" } },
      { type: "response_item", payload: { type: "function_call", call_id: "c3", name: "shell", arguments: '{"command":["bash","-lc","npm test"]}' } },
      { type: "response_item", payload: { type: "reasoning", encrypted_content: "x" } },
    ]);
    expect(blocks(ops).map((b) => (b.kind === "tool" ? `${b.name}: ${b.summary}` : `${b.kind}: ${(b as any).text}`))).toEqual([
      "user: fix the bug",
      "text: Reading the task.\n",
      "bash: af inbox",
      "apply_patch: calc.js",
      "shell: bash -lc npm test",
    ]);
    expect(ops.find((o) => o.op === "result")).toEqual({ op: "result", id: "c1", output: "--- m12 from lead ---", error: false });
  });
});

describe("omp transcript", () => {
  test("text, tool calls (with partialArgs fallback) and results", () => {
    const ops = run(parseOmp, [
      { type: "session" },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "add div" }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "I’ll add `div`." }, { type: "toolCall", id: "k1", name: "read", arguments: {}, partialArgs: '{"path":"calc.js"}' }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "k1", content: [{ type: "text", text: "export function add" }], isError: false } },
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "k2", name: "edit", arguments: { i: "Adding guarded division", input: "[calc.js#6F9B]\nPUT >7:\nexport function div" } }] } },
    ]);
    const edit = blocks(ops).at(-1) as any;
    expect(edit.summary).toBe("calc.js — Adding guarded division");
    // omp's edit commands are not a diff: they are the input; the real diff comes with the result (parse-omp.test.ts)
    expect(edit.patch).toBeUndefined();
    expect(edit.input).toStartWith("[calc.js#6F9B]");
    expect(blocks(ops).slice(0, 3).map((b) => (b.kind === "tool" ? `${b.name}: ${b.summary}` : `${b.kind}: ${(b as any).text}`))).toEqual(["user: add div", "text: I’ll add `div`.", "read: calc.js"]);
    expect(ops.find((o) => o.op === "result")).toEqual({ op: "result", id: "k1", output: "export function add", error: false });
  });
});

describe("finding and following transcripts", () => {
  const pane = (over: Partial<HPane>): HPane => ({ machine: "local", id: "w1:p1", tabId: "w1:t1", workspaceId: "w1", agentStatus: "idle", cwd: "/proj", ...over });
  const id = "11111111-2222-3333-4444-555555555555";

  /** A fake home with claude, codex and omp transcripts. */
  function home() {
    const root = tmp();
    mkdirSync(join(root, ".claude/projects/-proj"), { recursive: true });
    mkdirSync(join(root, ".codex/sessions/2026/11/02"), { recursive: true });
    writeFileSync(join(root, ".claude/projects/-proj", `${id}.jsonl`), JSON.stringify({ type: "user", cwd: "/proj", message: { content: "hi" } }) + "\n");
    const old = join(root, ".claude/projects/-proj/99999999-2222-3333-4444-555555555555.jsonl");
    writeFileSync(old, JSON.stringify({ type: "user", cwd: "/proj" }) + "\n");
    utimesSync(old, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    writeFileSync(join(root, ".codex/sessions/2026/11/02/rollout-2026-11-02T14-16-30-abc-123.jsonl"), "");
    writeFileSync(join(root, "omp.jsonl"), "");
    return root;
  }

  /** The SSH file access, run for real in a local shell with HOME pointing at the fake home. */
  const shellFs = (root: string) =>
    new SshFS(async (cmd) => {
      const p = Bun.spawnSync(["sh", "-c", cmd], { env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe" });
      return { code: p.exitCode ?? -1, out: Buffer.from(p.stdout), err: p.stderr.toString() };
    });

  for (const [name, make] of [
    ["local files", (root: string) => new LocalFS({ claude: join(root, ".claude/projects"), codex: join(root, ".codex/sessions") }) as TranscriptFS],
    ["files over SSH (shell commands)", shellFs],
  ] as const) {
    test(`resolve by session id, Herdr path/id, argv, and folder only when unambiguous — ${name}`, async () => {
      const root = home();
      const fs = make(root);
      const none = async () => [] as string[][];
      const claudeFile = join(root, ".claude/projects/-proj", `${id}.jsonl`);
      const c = pane({ agent: "claude" });
      expect(await resolveTranscript(fs, { pane: c, panes: [c], knownSession: id, argv: none })).toEqual({ source: { agent: "claude", path: claudeFile, how: "session" } });
      expect(await resolveTranscript(fs, { pane: c, panes: [c], argv: async () => [["claude", "--resume", id]] })).toMatchObject({ source: { how: "session" } });
      expect(await resolveTranscript(fs, { pane: c, panes: [c], argv: none })).toEqual({ source: { agent: "claude", path: claudeFile, how: "folder" } }); // newest for the folder
      const twin = pane({ id: "w1:p2", agent: "claude" });
      expect(await resolveTranscript(fs, { pane: c, panes: [c, twin], argv: none })).toEqual({ reason: "2 claude agents run in /proj and the screen does not show which conversation is this one yet" });
      const elsewhere = pane({ id: "ds03~w1:p2", machine: "ds03", agent: "claude" });
      expect(await resolveTranscript(fs, { pane: c, panes: [c, elsewhere], argv: none })).toMatchObject({ source: { how: "folder" } }); // same folder on another machine does not count
      const x = pane({ agent: "codex", session: { kind: "id", value: "abc-123" } });
      expect(await resolveTranscript(fs, { pane: x, panes: [x], argv: none })).toMatchObject({ source: { agent: "codex", how: "session" } });
      const o = pane({ agent: "omp", session: { kind: "path", value: join(root, "omp.jsonl") } });
      expect(await resolveTranscript(fs, { pane: o, panes: [o], argv: none })).toEqual({ source: { agent: "omp", path: join(root, "omp.jsonl"), how: "session" } });
      expect(await resolveTranscript(fs, { pane: pane({ agent: "omp" }), panes: [], argv: none })).toEqual({ reason: "omp has not reported its session to Herdr yet" });
      expect(await resolveTranscript(fs, { pane: pane({}), panes: [], argv: none })).toEqual({ reason: "no agent in this pane" });
    });

    test(`the tail returns only appended entries, survives partial and multi-byte lines, resets on rewrite — ${name}`, async () => {
      const root = tmp();
      const path = join(root, "t.jsonl");
      const fs = make(root);
      const line = (text: string) => JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
      writeFileSync(path, line("one") + "\n");
      const t = new TranscriptTail({ agent: "omp", path, how: "session" }, fs);
      expect(blocks((await t.read()).ops)).toEqual([{ kind: "text", text: "one" }]);
      const two = Buffer.from(line("二是中文") + "\n");
      const cut = two.indexOf(Buffer.from("中")) + 1; // inside a multi-byte character
      appendFileSync(path, two.subarray(0, cut));
      expect((await t.read()).ops).toEqual([]);
      appendFileSync(path, two.subarray(cut));
      expect(blocks((await t.read()).ops)).toEqual([{ kind: "text", text: "二是中文" }]);
      writeFileSync(path, line("fresh") + "\n");
      const r = await t.read();
      expect(r.reset).toBe(true);
      expect(blocks(r.ops)).toEqual([{ kind: "text", text: "fresh" }]);
    });
  }

  test("several claude agents in one folder: the screen tells which transcript is whose", async () => {
    const root = tmp();
    const dir = join(root, ".claude/projects/-proj");
    mkdirSync(dir, { recursive: true });
    const conv = (id: string, prompt: string, reply: string) => {
      const lines = [
        { type: "user", cwd: "/proj", message: { role: "user", content: prompt } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: reply }] } },
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "node test.js" } }] } },
      ];
      writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      return join(dir, `${id}.jsonl`);
    };
    const lead = conv("aaaaaaaa-0000-0000-0000-000000000001", "[agent-flow] New message m16 from agent-flow. Run: af inbox", "**mul** and **div** are both in calc.js, and all tests pass.");
    const other = conv("aaaaaaaa-0000-0000-0000-000000000002", "explain the Cauchy-Schwarz inequality", "柯西-施瓦茨不等式：在任意内积空间中，两个向量内积的绝对值不超过它们范数的乘积");
    const fs = new LocalFS({ claude: join(root, ".claude/projects"), codex: join(root, "none") });
    const leadScreen = "❯ [agent-flow] New message m16 from agent-flow. Run: af inbox\n\n● mul and div are both in calc.js, and all tests pass.\n● Bash(node test.js)\n  ⎿  all tests passed\n\n❯ 我";
    expect(screenSnippets(leadScreen).length).toBe(3); // the half-typed "我" is too short to count
    expect(await matchByScreen(fs, [lead, other], leadScreen)).toBe(lead);
    expect(await matchByScreen(fs, [lead, other], "● 柯西-施瓦茨不等式：在任意内积空间中，两个向量内积的绝对值\n❯ explain the Cauchy-Schwarz inequality")).toBe(other);
    expect(await matchByScreen(fs, [lead, other], "❯ something neither of them said at all")).toBeUndefined();

    const a = pane({ agent: "claude" });
    const b = pane({ id: "w1:p2", agent: "claude" });
    expect(await resolveTranscript(fs, { pane: a, panes: [a, b], argv: async () => [], screen: async () => leadScreen })).toEqual({ source: { agent: "claude", path: lead, how: "screen" } });
    expect(await resolveTranscript(fs, { pane: a, panes: [a, b], argv: async () => [], screen: async () => "" })).toMatchObject({ reason: expect.stringContaining("does not show which conversation") });
    // a path reported by the SessionStart hook wins over everything
    expect(await resolveTranscript(fs, { pane: a, panes: [a, b], knownPath: other, argv: async () => [], screen: async () => leadScreen })).toEqual({ source: { agent: "claude", path: other, how: "session" } });
  });

  for (const [name, make] of [
    ["local files", (root: string) => new LocalFS({ claude: join(root, ".claude/projects"), codex: join(root, ".codex/sessions") }) as TranscriptFS],
    ["files over SSH (shell commands)", shellFs],
  ] as const)
    test(`the running process says which conversation is the pane's: claude's session registry, codex's open rollout — ${name}`, async () => {
      const root = home();
      const fs = make(root);
      const dir = join(root, ".claude/projects/-proj");
      const mine = join(dir, "22222222-2222-3333-4444-555555555555.jsonl");
      writeFileSync(mine, JSON.stringify({ type: "user", cwd: "/proj", message: { content: "mine" } }) + "\n");
      mkdirSync(join(root, ".claude/sessions"), { recursive: true });
      writeFileSync(join(root, ".claude/sessions/4242.json"), JSON.stringify({ pid: 4242, sessionId: "22222222-2222-3333-4444-555555555555", cwd: "/proj" }));
      writeFileSync(join(root, ".claude/sessions/4343.json"), JSON.stringify({ pid: 9999, sessionId: id })); // a stale file for another pid
      const a = pane({ agent: "claude" });
      const twin = pane({ id: "w1:p2", agent: "claude" });
      const none = async () => [] as string[][];
      // two claude agents in /proj: only the process tells them apart (no title, no screen)
      expect(await resolveTranscript(fs, { pane: a, panes: [a, twin], argv: none, pids: async () => [4242] })).toEqual({ source: { agent: "claude", path: mine, how: "session" } });
      expect(await resolveTranscript(fs, { pane: a, panes: [a, twin], argv: none, pids: async () => [4343] })).toMatchObject({ reason: expect.stringContaining("2 claude agents") });
      expect(await fs.claudeSessionOfPid(-1)).toBeUndefined();

      // a pane that runs `claude attach <job>`: the agent is a background job of claude's daemon (no record for the
      // pane's process), and it went on in a file of its own — not the session agent-flow started the pane with
      const job = join(dir, "87146d58-c7ab-4c92-9d10-1782e82c2f44.jsonl");
      writeFileSync(job, JSON.stringify({ type: "user", cwd: "/proj", message: { content: "the job" } }) + "\n");
      writeFileSync(join(root, ".claude/sessions/99070.json"), JSON.stringify({ pid: 99070, sessionId: "87146d58-c7ab-4c92-9d10-1782e82c2f44", cwd: "/proj", kind: "bg", jobId: "87146d58", updatedAt: 2 }));
      const attach = async () => [["claude", "attach", "87146d58"]];
      expect(await resolveTranscript(fs, { pane: a, panes: [a, twin], knownSession: "22222222-2222-3333-4444-555555555555", argv: attach, pids: async () => [5112] })).toEqual({ source: { agent: "claude", path: job, how: "session" } });
      // its file not written yet: locked to it; a job with no record: the other steps, as before
      writeFileSync(join(root, ".claude/sessions/99071.json"), JSON.stringify({ pid: 99071, sessionId: "abcdef12-0000-0000-0000-000000000000", kind: "bg", jobId: "abcdef12", updatedAt: 1 }));
      expect(await resolveTranscript(fs, { pane: a, panes: [a], argv: async () => [["claude", "attach", "abcdef12"]], pids: async () => [5112] })).toMatchObject({ source: { pending: true } });
      expect(await resolveTranscript(fs, { pane: a, panes: [a], knownSession: "22222222-2222-3333-4444-555555555555", argv: async () => [["claude", "attach", "0badc0de"]], pids: async () => [5112] })).toEqual({ source: { agent: "claude", path: mine, how: "session" } });
      expect(await fs.claudeSessionOfJob("x; rm -rf /")).toBeUndefined();

      // codex: the rollout its process holds open
      const lsof = Bun.spawnSync(["sh", "-c", "command -v lsof"]).exitCode === 0;
      if (!lsof) return;
      const rollout = join(root, ".codex/sessions/2026/11/02/rollout-2026-11-02T15-00-00-held-open.jsonl");
      writeFileSync(rollout, "");
      const holder = Bun.spawn(["sh", "-c", `exec 3>>'${rollout}'; sleep 20`]);
      try {
        await Bun.sleep(300);
        const x = pane({ agent: "codex" });
        const x2 = pane({ id: "w1:p3", agent: "codex" });
        expect(await resolveTranscript(fs, { pane: x, panes: [x, x2], argv: none, pids: async () => [holder.pid] })).toEqual({ source: { agent: "codex", path: rollout, how: "session" } });
      } finally {
        holder.kill();
      }

      // codex --approve-for-me: auto-review is a thread of its own in the same process and folder, held open first
      // and written last. It is never the pane's conversation (shown, it was the user's request over and over, each
      // answered {"outcome":"allow"})
      const meta = (id: string, source: unknown) => JSON.stringify({ type: "session_meta", payload: { id, cwd: "/proj", originator: "codex-tui", cli_version: "0.172.0", source, base_instructions: { text: "x".repeat(2000) } } }) + "\n";
      const main = join(root, ".codex/sessions/2026/11/02/rollout-2026-11-02T16-00-00-01a2128d-0000-7000-8000-00000000main.jsonl");
      const guardian = join(root, ".codex/sessions/2026/11/02/rollout-2026-11-02T16-00-05-01a2128d-0000-7000-8000-0000guardian.jsonl");
      writeFileSync(main, meta("01a2128d-0000-7000-8000-00000000main", "cli"));
      writeFileSync(guardian, meta("01a2128d-0000-7000-8000-0000guardian", { subagent: { other: "guardian" } }));
      utimesSync(main, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
      const both = Bun.spawn(["sh", "-c", `exec 3>>'${guardian}' 4>>'${main}'; sleep 20`]);
      try {
        await Bun.sleep(300);
        const x = pane({ agent: "codex" });
        expect(await resolveTranscript(fs, { pane: x, panes: [x], argv: none, pids: async () => [both.pid] })).toEqual({ source: { agent: "codex", path: main, how: "session" } });
      } finally {
        both.kill();
      }
      // only the review held open: checked, the conversation is not open
      const reviewOnly = Bun.spawn(["sh", "-c", `exec 3>>'${guardian}'; sleep 20`]);
      try {
        await Bun.sleep(300);
        expect(await fs.codexRolloutOfPids([reviewOnly.pid])).toBeNull();
      } finally {
        reviewOnly.kill();
      }
      // and the folder's newest rollout (the review) is not taken for the conversation
      expect((await fs.codexForFolder("/proj", 15))[0]?.path).toBe(main);
    });

  test("a fresh agent is locked to its own conversation before writing anything, and never shown an older one", async () => {
    const root = home(); // has an older claude transcript for /proj, and a codex rollout
    const fs = new LocalFS({ claude: join(root, ".claude/projects"), codex: join(root, ".codex/sessions") });
    const none = async () => [] as string[][];
    const fresh = "33333333-2222-3333-4444-555555555555";
    mkdirSync(join(root, ".claude/sessions"), { recursive: true });
    writeFileSync(join(root, ".claude/sessions/5151.json"), JSON.stringify({ pid: 5151, sessionId: fresh, cwd: "/proj" }));
    const c = pane({ agent: "claude" });

    // claude alone in /proj, nothing sent: its own (empty) conversation, not the older one in the folder
    expect(await resolveTranscript(fs, { pane: c, panes: [c], argv: none, pids: async () => [5151] })).toEqual({ source: { agent: "claude", path: "", how: "session", pending: true } });
    expect(await resolveTranscript(fs, { pane: c, panes: [c], argv: none })).toMatchObject({ source: { how: "folder" } }); // without the process: the old guess
    // ... claude --resume <id> shows that conversation until it writes its own
    expect(await resolveTranscript(fs, { pane: c, panes: [c], argv: async () => [["claude", "--resume", id]], pids: async () => [5151] })).toMatchObject({ source: { how: "session", path: expect.stringContaining(id) } });
    // the first message creates the file: from then on it is that file
    const file = join(root, ".claude/projects/-proj", `${fresh}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "user", cwd: "/proj", message: { content: "hello" } }) + "\n");
    expect(await resolveTranscript(fs, { pane: c, panes: [c], argv: none, pids: async () => [5151] })).toEqual({ source: { agent: "claude", path: file, how: "session" } });

    // omp: Herdr knows the path at once; the file comes with the first message
    const later = join(root, "omp-later.jsonl");
    const o = pane({ agent: "omp", session: { kind: "path", value: later } });
    expect(await resolveTranscript(fs, { pane: o, panes: [o], argv: none })).toEqual({ source: { agent: "omp", path: later, how: "session", pending: true } });
    // a session agent-flow gave the agent, not written yet
    expect(await resolveTranscript(fs, { pane: c, panes: [c], argv: none, knownSession: "44444444-2222-3333-4444-555555555555" })).toMatchObject({ source: { pending: true } });

    // codex: no rollout open means nothing sent yet (not the newest rollout in the folder)
    const stub = (open: string | null | undefined) => Object.assign(Object.create(fs), { codexRolloutOfPids: async () => open }) as TranscriptFS;
    const x = pane({ agent: "codex" });
    expect(await resolveTranscript(stub(null), { pane: x, panes: [x], argv: none, pids: async () => [7] })).toEqual({ source: { agent: "codex", path: "", how: "session", pending: true } });
    const rollout = join(root, ".codex/sessions/2026/11/02/rollout-2026-11-02T14-16-30-abc-123.jsonl");
    expect(await resolveTranscript(stub(rollout), { pane: x, panes: [x], argv: none, pids: async () => [7] })).toEqual({ source: { agent: "codex", path: rollout, how: "session" } });
    // codex resume <id>: that conversation, before it writes anything of its own
    const resumed = join(root, ".codex/sessions/2026/11/02/rollout-2026-11-02T15-00-00-01a19ae6-f5c1-7b70-bf1d-6b1cd834650a.jsonl");
    writeFileSync(resumed, "");
    expect(await resolveTranscript(stub(null), { pane: x, panes: [x], argv: async () => [["codex", "resume", "01a19ae6-f5c1-7b70-bf1d-6b1cd834650a"]], pids: async () => [7] })).toEqual({ source: { agent: "codex", path: resumed, how: "session" } });
    // lsof could not run: the old guesses
    writeFileSync(rollout, JSON.stringify({ type: "session_meta", payload: { cwd: "/proj" } }) + "\n");
    expect(await resolveTranscript(stub(undefined), { pane: x, panes: [x], argv: none, pids: async () => [7] })).toMatchObject({ source: { how: "folder" } });
  });

  for (const [name, make] of [
    ["local files", (root: string) => new LocalFS({ claude: join(root, ".claude/projects"), codex: join(root, ".codex/sessions") }) as TranscriptFS],
    ["files over SSH (shell commands)", shellFs],
  ] as const)
    test(`codex closes its rollout between turns: an idle codex is still shown its conversation, a fresh one is not shown an old one — ${name}`, async () => {
      // captured live (codex 0.172): no rollout held open during the turn or after it, Herdr told nothing
      const root = home();
      const day = join(root, ".codex/sessions/2026/11/26");
      mkdirSync(day, { recursive: true });
      const rollout = (id: string, ageS: number, cwd = "/proj") => {
        const f = join(day, `rollout-2026-11-26T18-41-50-${id}.jsonl`);
        writeFileSync(f, JSON.stringify({ type: "session_meta", payload: { id, cwd, originator: "codex-tui", source: "cli", thread_source: "user" } }) + "\n");
        utimesSync(f, new Date(Date.now() - ageS * 1000), new Date(Date.now() - ageS * 1000));
        return f;
      };
      const older = rollout("01a20000-0000-7000-8000-000000000001", 3600);
      const mine = rollout("01a21772-82ec-7fe0-9b3b-6d6dc7c74630", 60);
      writeFileSync(join(root, ".codex/session_index.jsonl"), [
        { id: "01a20000-0000-7000-8000-000000000001", thread_name: "Old work", updated_at: "2026-11-26T09:00:00Z" },
        { id: "01a21772-82ec-7fe0-9b3b-6d6dc7c74630", thread_name: "Fix calc", updated_at: "2026-11-26T10:41:00Z" },
        { id: "01a21772-82ec-7fe0-9b3b-6d6dc7c74630", thread_name: "Fix and test addition", updated_at: "2026-11-26T10:43:03Z" },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n");
      const base = make(root);
      const fs = (startedAgoS: number | undefined) => Object.assign(Object.create(base), { codexRolloutOfPids: async () => null, codexStartOfPids: async () => (startedAgoS === undefined ? undefined : Date.now() - startedAgoS * 1000) }) as TranscriptFS;
      const none = async () => [] as string[][];
      const x = pane({ agent: "codex", title: "af-codex-test" });
      const pids = async () => [77108];

      // started before its rollout was last written: that is its conversation (not the empty "new conversation")
      expect(await resolveTranscript(fs(220), { pane: x, panes: [x], argv: none, pids })).toEqual({ source: { agent: "codex", path: mine, how: "folder" } });
      // started after the folder's last write: a fresh codex, locked to its own conversation
      expect(await resolveTranscript(fs(10), { pane: x, panes: [x], argv: none, pids })).toMatchObject({ source: { pending: true } });
      // the title names the thread (its latest name): found even with other codex agents in the folder, and even when
      // it wrote nothing since it started (`codex resume` from its list)
      const titled = pane({ agent: "codex", title: "⠴ Fix and test addition | af-codex-test" });
      const twin = pane({ id: "w1:p2", agent: "codex" });
      expect(await resolveTranscript(fs(10), { pane: titled, panes: [titled, twin], argv: none, pids })).toEqual({ source: { agent: "codex", path: mine, how: "title" } });
      expect(await resolveTranscript(fs(10), { pane: pane({ agent: "codex", title: "Old work | proj" }), panes: [], argv: none, pids })).toEqual({ source: { agent: "codex", path: older, how: "title" } });
      // a name it no longer has does not count
      expect(await resolveTranscript(fs(10), { pane: pane({ agent: "codex", title: "Fix calc | proj" }), panes: [], argv: none, pids })).toMatchObject({ source: { pending: true } });
      // a session agent-flow knows still wins
      expect(await resolveTranscript(fs(10), { pane: x, panes: [x], knownSession: "01a20000-0000-7000-8000-000000000001", argv: none, pids })).toEqual({ source: { agent: "codex", path: older, how: "session" } });
      // the real lookups behind the stubs
      expect((await base.codexForFolder("/proj", 15)).map((r) => r.path)).toEqual([mine, older]);
      expect(Math.abs((await base.codexForFolder("/proj", 15))[0]!.mtime - (Date.now() - 60_000))).toBeLessThan(2000);
      expect(await base.codexIdsNamed("Fix and test addition")).toEqual(["01a21772-82ec-7fe0-9b3b-6d6dc7c74630"]);
      expect(await base.codexIdsNamed("Fix calc")).toEqual([]);
      expect(await base.codexIdsNamed("it's \"quoted\"")).toEqual([]);
      const sleeper = Bun.spawn(["sh", "-c", "exec -a codex sleep 20"]);
      try {
        await Bun.sleep(1200);
        const t = await base.codexStartOfPids([sleeper.pid]);
        expect(t !== undefined && Math.abs(t - (Date.now() - 1200)) < 2500).toBe(true);
      } finally {
        sleeper.kill();
      }
    });

  for (const [name, make] of [
    ["local files", (root: string) => new LocalFS({ claude: join(root, ".claude/projects"), codex: join(root, ".codex/sessions") }) as TranscriptFS],
    ["files over SSH (shell commands)", shellFs],
  ] as const)
    test(`codex: what Herdr reports is checked (one background service reports every conversation, auto-review's too, as one pane) — ${name}`, async () => {
      const root = home();
      const day = join(root, ".codex/sessions/2026/11/26");
      mkdirSync(day, { recursive: true });
      const rollout = (id: string, cwd: string, source: unknown = "cli") => {
        const f = join(day, `rollout-2026-11-26T18-41-50-${id}.jsonl`);
        writeFileSync(f, JSON.stringify({ type: "session_meta", payload: { id, cwd, originator: "codex-tui", source } }) + "\n");
        return f;
      };
      const mine = rollout("01a20d1b-4796-7da2-9c64-7b5a4e514b47", "/proj");
      const review = rollout("01a2128d-0000-7000-8000-0000000guard", "/proj", { subagent: { other: "guardian" } });
      const elsewhere = rollout("01a21772-82ec-7fe0-9b3b-6d6dc7c74630", "/private/tmp/af-codex-test");
      writeFileSync(join(root, ".codex/session_index.jsonl"), JSON.stringify({ id: "01a20d1b-4796-7da2-9c64-7b5a4e514b47", thread_name: "接手 fbrt 项目主会话" }) + "\n");
      const fs = Object.assign(Object.create(make(root)), { codexRolloutOfPids: async () => null, codexStartOfPids: async () => Date.now() - 3600_000 }) as TranscriptFS;
      const none = async () => [] as string[][];
      const pids = async () => [11641];
      const reported = (value: string, title?: string) => pane({ agent: "codex", title, session: { kind: "id", value } });

      // Herdr says auto-review's thread: never shown (it was the user's request over and over, {"outcome":"allow"})
      expect(await resolveTranscript(fs, { pane: reported("01a2128d-0000-7000-8000-0000000guard"), panes: [], argv: none, pids })).toEqual({ source: { agent: "codex", path: mine, how: "folder" } });
      // Herdr says a thread of another folder (another pane's): not this pane's
      expect(await resolveTranscript(fs, { pane: reported("01a21772-82ec-7fe0-9b3b-6d6dc7c74630"), panes: [], argv: none, pids })).toEqual({ source: { agent: "codex", path: mine, how: "folder" } });
      // Herdr's report of this folder's thread still counts
      expect(await resolveTranscript(fs, { pane: reported("01a20d1b-4796-7da2-9c64-7b5a4e514b47"), panes: [], argv: none, pids })).toEqual({ source: { agent: "codex", path: mine, how: "session" } });
      // the title (drawn by the pane's own codex) comes before Herdr's report
      const other = rollout("01a20000-0000-7000-8000-000000000009", "/proj");
      expect(await resolveTranscript(fs, { pane: reported("01a20000-0000-7000-8000-000000000009", "接手 fbrt 项目主会话 | proj"), panes: [], argv: none, pids })).toEqual({ source: { agent: "codex", path: mine, how: "title" } });
      expect(await resolveTranscript(fs, { pane: reported("01a20000-0000-7000-8000-000000000009"), panes: [], argv: none, pids })).toEqual({ source: { agent: "codex", path: other, how: "session" } });
      // agent-flow's own record of auto-review's thread is not taken either
      expect(await resolveTranscript(fs, { pane: pane({ agent: "codex" }), panes: [], knownPath: review, argv: none, pids })).toMatchObject({ source: { how: "folder" } });
      expect(await resolveTranscript(fs, { pane: pane({ agent: "codex" }), panes: [], knownPath: elsewhere, argv: none, pids })).toEqual({ source: { agent: "codex", path: elsewhere, how: "session" } });
      expect(await codexHead(fs, review)).toEqual({ cwd: "/proj", subagent: true });
      expect(await codexHead(fs, join(day, "gone.jsonl"))).toBeUndefined();
      // a pane that changed agent (claude → codex): the transcript recorded for it is the other agent's, and the chat
      // view showed an empty conversation for it
      const claudeFile = join(root, ".claude/projects/-proj", "11111111-2222-3333-4444-555555555555.jsonl");
      expect(await codexHead(fs, claudeFile)).toBeUndefined();
      expect(await resolveTranscript(fs, { pane: pane({ agent: "codex" }), panes: [], knownPath: claudeFile, argv: none, pids })).toMatchObject({ source: { agent: "codex", how: "folder" } });
      // and the other way: a codex rollout recorded for a pane now running claude
      expect(await resolveTranscript(fs, { pane: pane({ agent: "claude" }), panes: [], knownPath: mine, argv: none, pids })).toMatchObject({ source: { agent: "claude", how: "folder" } });
      // a session kept for the pane may be another agent's (the pane changed agent): known by where its file lives, so
      // the chat view does not take it as this agent's (it showed a "New conversation" for an exited codex)
      expect([sessionAgent(claudeFile), sessionAgent(mine), sessionAgent("/x/y.jsonl")]).toEqual(["claude", "codex", undefined]);
      // a session_meta longer than the window read for the head (base_instructions: 27 KB in a real rollout) still
      // marks a rollout
      const long = join(day, "rollout-2026-11-26T19-00-00-01a20000-1111-7000-8000-000000000010.jsonl");
      writeFileSync(long, JSON.stringify({ type: "session_meta", payload: { cwd: "/proj", base_instructions: { text: "x".repeat(26_000) } } }) + "\n");
      expect(await codexHead(fs, long)).toEqual({ cwd: "/proj", subagent: false });
    });

  test("codex helpers: its start among ps lines, the thread of a file, the name in a title, renames", () => {
    const now = 1_795_700_000;
    const ps = [" 77108 03:42 codex -s workspace-write -a on-request", " 77200 00:05 /opt/homebrew/bin/codex-exec-server", " 77300 00:02 /bin/zsh -c python3 test_calc.py", `#now ${now}`].join("\n");
    expect(parseCodexStart(ps)).toBe((now - 222) * 1000);
    expect(parseCodexStart(`#now ${now}`)).toBeUndefined();
    expect(codexIdOf("/h/.codex/sessions/2026/11/26/rollout-2026-11-26T18-41-50-01a21772-82ec-7fe0-9b3b-6d6dc7c74630.jsonl")).toBe("01a21772-82ec-7fe0-9b3b-6d6dc7c74630");
    expect(codexTitleName("接手 fbrt 项目主会话 | fbrt")).toBe("接手 fbrt 项目主会话");
    expect(codexTitleName("⠴ Fix and test addition | af-codex-test")).toBe("Fix and test addition");
    expect(codexTitleName("af-codex-test")).toBeUndefined();
    expect(codexTitleName(undefined)).toBeUndefined();
    expect(idsNamed(['{"id":"a","thread_name":"x"}', "not json", '{"id":"b","thread_name":"x"}', '{"id":"a","thread_name":"y"}'], "x")).toEqual(["b"]);
  });

  test("several claude agents in one folder: the conversation title (the terminal title) tells which is whose", async () => {
    const root = tmp();
    const dir = join(root, ".claude/projects/-proj");
    mkdirSync(dir, { recursive: true });
    const conv = (id: string, titles: string[], filler = 0) => {
      const lines: object[] = [{ type: "user", cwd: "/proj", message: { role: "user", content: "hi" } }];
      for (const t of titles) {
        lines.push({ type: "ai-title", aiTitle: t, sessionId: id });
        for (let i = 0; i < filler; i++) lines.push({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(1000) }] } });
      }
      writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      return join(dir, `${id}.jsonl`);
    };
    // the title was set early and the file grew a lot since: still found
    const ppt = conv("bbbbbbbb-0000-0000-0000-000000000001", ["PPT 大纲", "技术创新与\"卡脖子\"问题PPT"], 400);
    const paper = conv("bbbbbbbb-0000-0000-0000-000000000002", ["同步远程的paper撰写"]);
    const fork = conv("bbbbbbbb-0000-0000-0000-000000000003", ["同步远程的paper撰写", "同步远程的paper撰写 ⑂"]);
    const fs = new LocalFS({ claude: join(root, ".claude/projects"), codex: join(root, "none") });
    expect(await claudeTitle(fs, ppt)).toBe('技术创新与"卡脖子"问题PPT');
    const a = pane({ agent: "claude", title: '技术创新与"卡脖子"问题PPT' });
    const b = pane({ id: "w1:p2", agent: "claude", title: "同步远程的paper撰写" });
    const c = pane({ id: "w1:p3", agent: "claude", title: "同步远程的paper撰写 ⑂" });
    const panes = [a, b, c];
    const blank = { argv: async () => [], screen: async () => "" };
    expect(await resolveTranscript(fs, { pane: a, panes, ...blank })).toEqual({ source: { agent: "claude", path: ppt, how: "title" } });
    expect(await resolveTranscript(fs, { pane: b, panes, ...blank })).toEqual({ source: { agent: "claude", path: paper, how: "title" } });
    expect(await resolveTranscript(fs, { pane: c, panes, ...blank })).toEqual({ source: { agent: "claude", path: fork, how: "title" } });
    // a title that is not unique, or not a conversation title at all, decides nothing
    conv("bbbbbbbb-0000-0000-0000-000000000004", ["同步远程的paper撰写"]);
    expect(await resolveTranscript(fs, { pane: b, panes, ...blank })).toMatchObject({ reason: expect.stringContaining("does not show which conversation") });
    expect(await resolveTranscript(fs, { pane: pane({ agent: "claude", title: "Claude Code" }), panes, ...blank })).toMatchObject({ reason: expect.any(String) });
  });

  test("huge lines do not push the conversation out of the first window; earlier parts load on request; images go by reference", async () => {
    const root = tmp();
    const path = join(root, "shots.jsonl");
    const png = `data:image/png;base64,${Buffer.alloc(300_000, 7).toString("base64")}`; // a 400 KB screenshot
    const lines: string[] = [];
    for (let i = 0; i < 60; i++) {
      lines.push(JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: `question ${i}` }] } }));
      lines.push(JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `answer ${i}` }] } }));
      lines.push(JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: `shot ${i}` }, { type: "image", data: png.split(",")[1], mimeType: "image/png" }] } }));
    }
    writeFileSync(path, lines.join("\n") + "\n"); // ~24 MB, almost all of it images
    const t = new TranscriptTail({ agent: "omp", path, how: "session" }, new LocalFS(), 100_000);
    const first = (await t.read()).ops;
    const texts = (ops: any[]) => ops.filter((o) => o.op === "add" && o.entry.block.kind === "user").map((o) => o.entry.block.text);
    // a window of ~100 KB of conversation: every line counts at most 4 KB, so the screenshots do not crowd it out
    expect(texts(first).length).toBeGreaterThan(30);
    expect(texts(first).at(-1)).toBe("shot 59");
    expect(t.more).toBe(true);
    // images are references, fetched again from the line they are on
    const imgs = first.flatMap((o: any) => (o.op === "add" ? (o.entry.block.images ?? []) : []));
    expect(imgs.length).toBeGreaterThan(5);
    expect(imgs.every((i: string) => i.startsWith("afimg:"))).toBe(true);
    expect(JSON.stringify(first).length).toBeLessThan(50_000); // not megabytes
    const img = await chatImage(imgs[0]!.slice(6));
    expect(img?.type).toBe("image/png");
    expect(img?.bytes.length).toBe(300_000);
    expect(await chatImage("nope")).toBeUndefined();
    // earlier parts, back to the start, each line once, in order, with keys of their own
    const all = [...texts(first)];
    const keys = new Set(first.filter((o: any) => o.op === "add").map((o: any) => o.entry.key));
    for (let guard = 0; t.more && guard < 20; guard++) {
      const { ops, more } = await t.readEarlier();
      all.unshift(...texts(ops));
      for (const o of ops as any[]) if (o.op === "add") (expect(keys.has(o.entry.key)).toBe(false), keys.add(o.entry.key));
      expect(more).toBe(t.more);
    }
    expect(t.more).toBe(false);
    expect(all).toEqual(Array.from({ length: 60 }, (_, i) => [`question ${i}`, `shot ${i}`]).flat());
    // appended lines still arrive
    appendFileSync(path, JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "later" }] } }) + "\n");
    expect(texts((await t.read()).ops)).toEqual(["later"]);
  });

  test("a large transcript opens at its last part, from a whole line", async () => {
    const root = tmp();
    const path = join(root, "big.jsonl");
    const line = (n: number) => JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `entry ${n} ${"x".repeat(80)}` }] } });
    writeFileSync(path, Array.from({ length: 200 }, (_, i) => line(i)).join("\n") + "\n");
    const t = new TranscriptTail({ agent: "omp", path, how: "session" }, new LocalFS(), 5000);
    const got = blocks((await t.read()).ops).map((b: any) => Number(b.text.split(" ")[1]));
    expect(got.at(-1)).toBe(199);
    expect(got.length).toBeLessThan(60); // ~5000 bytes of ~140-byte lines
    expect(got.length).toBeGreaterThan(20);
    expect(got).toEqual(Array.from({ length: got.length }, (_, i) => 200 - got.length + i)); // contiguous, newest last
    expect(t.skipped).toBeGreaterThan(0);
  });
});
