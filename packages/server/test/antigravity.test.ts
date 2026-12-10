import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatOp, HPane } from "@af/core";
import { adapterFor } from "../src/agents-kit/index.ts";
import { agentOf, screenStatus } from "../src/afd-backend.ts";
import { keptOptions, resumeArgs, sessionOf } from "../src/agent-session.ts";
import { inputText } from "../src/controls.ts";
import { parseMenu } from "../src/menu.ts";
import { LocalFS, resolveTranscript, sessionAgent } from "../src/transcripts/index.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const RULE = "─".repeat(120);
const ID = "deae0ed1-e0d6-4650-9346-97d560c91fbf";

// screens of agy 1.5.27, as read from a pane
const IDLE = ["      ▄▀▀▄        Antigravity CLI 1.5.27", "", RULE, "\x1b[0m\x1b[94m>\x1b[0m \x1b[0m\x1b[90mAccept-edits mode: file edits auto-approved (shift+tab to cycle)\x1b[0m", RULE, "? for shortcuts                    accept-edits · Gemini 4 Neon · high"].join("\n");
const TYPED = [RULE, "\x1b[0m\x1b[94m>\x1b[0m half a thought", RULE, "                                   accept-edits · Gemini 4 Neon · high"].join("\n");
const WORKING = ["● Running (sleep 5 && uname -s) (ctrl+o to expand)", "⢿  Running command... 3s", RULE, ">", RULE, "esc to cancel                      accept-edits · Gemini 4 Neon · high"].join("\n");
const SLASH = [RULE, "> /", RULE, "> /add-dir                        Add a directory to the workspace", "  /agents                         List available custom agents", "   ↓ 92 more", "  ↑/↓ Navigate · enter Select · tab Complete", "esc to cancel                      accept-edits · Gemini 4 Neon · high"].join("\n");
const TRUST = ["Accessing workspace:", "", "/Users/u/proj", "", "Do you trust the contents of this project?", "", "Antigravity CLI requires permission to read, edit, and execute files here.", "", "> Yes, I trust this folder", "  No, exit", "", "  ↑/↓ Navigate · enter Confirm", "                                   accept-edits · Gemini 4 Neon · high"].join("\n");

describe("antigravity (agy)", () => {
  test("its process, its screen: the input box, a turn, its list of commands, a question", () => {
    expect(agentOf([{ argv: ["/bin/zsh", "-l"] }, { argv: ["/Users/u/.local/share/antigravity-cli/bin/agy", "--model=gemini-4-neon"] }])).toBe("antigravity");
    expect(inputText("antigravity", IDLE)).toBe("");
    expect(inputText("antigravity", TYPED)).toBe("half a thought");
    expect(inputText("antigravity", WORKING)).toBe("");
    expect(inputText("antigravity", TRUST)).toBeUndefined();
    expect(screenStatus("antigravity", IDLE, undefined)).toBe("idle");
    expect(screenStatus("antigravity", WORKING, undefined)).toBe("working");
    expect(screenStatus("antigravity", SLASH, undefined)).toBe("idle"); // "esc to cancel", but no spinner: its "/" list
    expect(screenStatus("antigravity", TRUST, undefined)).toBe("blocked");
    expect(parseMenu(SLASH, "antigravity")).toBeUndefined(); // its box is on screen: the list under it is not a question
    const menu = parseMenu(TRUST, "antigravity")!;
    expect(menu.options.map((o) => [o.label, o.selected])).toEqual([["Yes, I trust this folder", true], ["No, exit", false]]);
    expect(menu.hint).toBe("↑/↓ Navigate · enter Confirm");
    expect(menu.question.at(-1)).toBe("Antigravity CLI requires permission to read, edit, and execute files here.");
  });

  test("started as agy; resumed on its conversation with the options it had", () => {
    const a = adapterFor("antigravity");
    expect(a.bin).toBe("agy");
    expect(a.protocolVia).toBe("first-message");
    expect(keptOptions("antigravity", ["--model=gemini-4-neon", "--conversation", "old", "-c", "--mode", "plan", "-i", "first message"])).toEqual(["--model=gemini-4-neon", "--mode", "plan"]);
    expect(resumeArgs("antigravity", ["--model=gemini-4-neon", "--conversation=old"], { id: ID })).toEqual(["--model=gemini-4-neon", `--conversation=${ID}`]);
    expect(resumeArgs("antigravity", [], {})).toBeUndefined();
    const path = `/Users/u/.gemini/antigravity-cli/brain/${ID}/.system_generated/logs/transcript_full.jsonl`;
    expect(sessionOf("antigravity", { agent: "antigravity", path, how: "session" }, undefined)).toEqual({ id: ID, path });
    expect(sessionAgent(path)).toBe("antigravity");
    expect(sessionAgent("/Users/u/.gemini/tmp/proj/chats/session-x.jsonl")).toBe("gemini");
  });

  test("its transcript: the request without what agy adds, thinking, tool calls with their results in order, the reply", () => {
    const ctx = { n: 0 };
    const ops: ChatOp[] = readFileSync(join(import.meta.dir, "fixtures/antigravity-transcript.jsonl"), "utf8").trim().split("\n").flatMap((l) => adapterFor("antigravity").parse(JSON.parse(l), ctx));
    const blocks = ops.flatMap((o) => (o.op === "add" ? [o.entry.block] : []));
    expect(blocks.map((b) => b.kind)).toEqual(["user", "thinking", "tool", "tool", "text"]);
    expect(blocks[0]).toMatchObject({ kind: "user", text: "Run the shell command: sleep 5 && uname -s . Then read the first 3 lines of the file README.md if there is one (do not change any file). Then reply in one short sentence." });
    expect(blocks[2]).toMatchObject({ kind: "tool", name: "Bash", summary: "sleep 5 && uname -s", done: false });
    expect(blocks[3]).toMatchObject({ kind: "tool", name: "read_file", summary: "/Users/zhengqiaoyi/oh/README.md @1" });
    expect(blocks[4]).toMatchObject({ kind: "text", text: "The command output `Darwin`, and there is no `README.md` file in `/Users/zhengqiaoyi/oh`." });
    const results = ops.flatMap((o) => (o.op === "result" ? [o] : []));
    expect(results.map((r) => [r.id, r.output, r.error])).toEqual([
      [(blocks[2] as any).id, "Darwin", false],
      [(blocks[3] as any).id, "Encountered error in step execution: file does not exist", true],
    ]);
    expect(ops.find((o) => o.op === "meta")).toMatchObject({ meta: { model: "gemini-4-neon-high", contextTokens: 16177 } });
    // an unknown or broken line gives nothing
    expect(adapterFor("antigravity").parse({ type: "SOMETHING_NEW" }, ctx)).toEqual([]);
    expect(adapterFor("antigravity").parse(null, ctx)).toEqual([]);
  });

  test("the conversation of a pane: the one it was started on; for one that exited, what was known", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "af-agy-")));
    dirs.push(home);
    const root = join(home, ".gemini/antigravity-cli");
    const file = join(root, "brain", ID, ".system_generated/logs/transcript_full.jsonl");
    mkdirSync(join(root, "brain", ID, ".system_generated/logs"), { recursive: true });
    writeFileSync(file, "{}\n");
    writeFileSync(join(root, "history.jsonl"), JSON.stringify({ display: "hi", timestamp: 1000, workspace: "/w/proj", conversationId: ID, type: "message" }) + "\n");
    // the files are looked for under $HOME of the machine the file system reads
    const fs = new LocalFS();
    const sh = fs.sh.bind(fs);
    fs.sh = (cmd, t) => sh(`HOME=${JSON.stringify(home)}; ${cmd}`, t);
    const pane = { machine: "local", id: "w1:p1", tabId: "w1:t1", workspaceId: "w1", agent: "antigravity", agentStatus: "idle", cwd: "/w/proj" } as HPane;
    const base = { pane, panes: [pane], pids: async () => [] };
    expect(await resolveTranscript(fs, { ...base, argv: async () => [["agy", `--conversation=${ID}`]] })).toEqual({ source: { agent: "antigravity", path: file, how: "session" } });
    // nothing says which: the folder's last conversation, marked as a guess
    expect(await resolveTranscript(fs, { ...base, argv: async () => [["agy"]] })).toEqual({ source: { agent: "antigravity", path: file, how: "folder" } });
    expect(await resolveTranscript(fs, { ...base, pane: { ...pane, cwd: "/w/other" }, argv: async () => [["agy"]] })).toEqual({ reason: "no antigravity conversation for this folder yet" });
    expect(await resolveTranscript(fs, { ...base, argv: async () => [], inactive: true, knownSession: ID })).toEqual({ source: { agent: "antigravity", path: file, how: "session" } });
    expect(await resolveTranscript(fs, { ...base, argv: async () => [], inactive: true })).toEqual({ reason: "antigravity conversation could not be located" });
  });
});
