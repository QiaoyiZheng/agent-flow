import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../../afd/src/daemon.ts";
import { listenOn } from "../../afd/src/main.ts";
import { Afd, agentOf, screenStatus } from "../src/afd-backend.ts";
import { claudeHookState } from "../src/hooks.ts";
import { DualBackend } from "../src/dual-backend.ts";
import { FakeBackend } from "./fake.ts";

const dirs: string[] = [];
const stops: (() => void)[] = [];
afterAll(() => {
  stops.forEach((f) => f());
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "afdb-")));
  dirs.push(d);
  return d;
};
const until = async (f: () => boolean | Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(60)) if (await f()) return true;
  return false;
};

/**
 * A stand-in for claude: a process whose name starts with "claude", with claude's input box ("❯" and a no-break
 * space between two rules). A line typed into it is a turn: "esc to interrupt" for a second, then the box again.
 */
function fakeClaude(bin: string) {
  const impl = join(bin, "claude.impl");
  writeFileSync(
    impl,
    [
      "box() { printf '\\342\\224\\200\\342\\224\\200\\342\\224\\200\\342\\224\\200\\342\\224\\200\\342\\224\\200\\342\\224\\200\\342\\224\\200\\n\\342\\235\\257\\302\\240\\n\\342\\224\\200\\342\\224\\200\\342\\224\\200\\342\\224\\200\\342\\224\\200\\342\\224\\200\\342\\224\\200\\342\\224\\200\\n'; }",
      "echo \"args: $*\"",
      "box",
      "while IFS= read -r line; do",
      "  printf '\\033[2J\\033[H\\342\\234\\273 Working\\342\\200\\246 (1s \\302\\267 thinking)\\n'",
      "  sleep 1",
      "  printf '\\033[2J\\033[Hdid: %s\\n' \"$line\"",
      "  box",
      "done",
    ].join("\n"),
  );
  writeFileSync(join(bin, "claude"), `#!/bin/bash\nexec -a claude-fake /bin/bash ${JSON.stringify(impl)} "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
}

async function setup() {
  const dir = tmp();
  const sock = join(dir, "afd.sock");
  const d = new Daemon(dir, ["/bin/sh"]); // not the user's login shell: its profile reorders PATH
  const l = listenOn(d, sock);
  const afd = new Afd(sock, { settleMs: 200, startTimeoutMs: 15_000, machinesFile: join(dir, "machines.json") });
  stops.push(() => {
    afd.close();
    for (const p of [...(d as any).panes.values()]) (d as any).removePane(p, "test over");
    l.stop(true);
  });
  const bin = tmp();
  fakeClaude(bin);
  return { afd, d, bin, cwd: tmp() };
}

describe("what a pane is, told from what afd reports", () => {
  test("the agent from its processes; its status from its screen and title", () => {
    expect(agentOf([{ argv: ["-zsh"] }])).toBeUndefined();
    expect(agentOf([{ argv: ["-zsh"] }, { argv: ["claude", "--resume", "x"] }])).toBe("claude");
    expect(agentOf([{ argv: ["node", "--import=/x/fix.mjs", "/opt/lib/gemini-cli/bundle/gemini.js"] }])).toBe("gemini");
    expect(agentOf([{ argv: ["bun", "/Users/u/.bun/bin/omp"] }])).toBe("omp");
    expect(agentOf([{ argv: ["/opt/homebrew/bin/codex", "resume", "id"] }])).toBe("codex");
    const box = "────────\n❯ \n────────\n  ⏵⏵ auto mode on";
    expect(screenStatus("claude", `⏺ done\n${box}`, "✳ Fix tests")).toBe("idle");
    expect(screenStatus("claude", `✻ Cooking… (3s · ↓ 225 tokens)\n${box}`, undefined)).toBe("working");
    expect(screenStatus("claude", `⏺ done\n${box}`, "⠂ Fix tests")).toBe("working");
    expect(screenStatus("claude", "────────\n Bash command\n rm -rf build\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend", undefined)).toBe("blocked");
    expect(screenStatus("codex", "• Working (12s • esc to interrupt)\n\n› Ask Codex to do anything\n", undefined)).toBe("working");
    expect(screenStatus("codex", "• Ran sleep 8\n\n› Ask Codex to do anything\n", undefined)).toBe("idle");
    expect(screenStatus("gemini", " ⠙ Thinking... (esc to cancel, 4s)\n▄▄▄▄\n > \n▀▀▀▀", undefined)).toBe("working");
  });
});

describe("an agent in a pane of afd", () => {
  test("started under a name, idle at its box; a message is a turn: working, then done; it exits to a shell", async () => {
    const { afd, bin, cwd } = await setup();
    const ws = await afd.createWorkspace("proj", cwd, { PATH: `${bin}:${process.env.PATH}` });
    // a pane made a moment ago: its shell may not be at its prompt yet
    let r = await afd.startAgent("t1-writer", "claude", ws.paneId, ["--flag", "a b"]);
    for (let i = 0; i < 40 && !r.ok && r.code === "pane_busy"; i++) {
      await Bun.sleep(200);
      r = await afd.startAgent("t1-writer", "claude", ws.paneId, ["--flag", "a b"]);
    }
    expect(r).toEqual({ ok: true });
    expect(await afd.readPane(ws.paneId, 20)).toContain("args: --flag a b");
    let p = (await afd.snapshot()).panes[0]!;
    expect([p.agent, p.agentName, p.agentStatus]).toEqual(["claude", "t1-writer", "idle"]);
    expect(await afd.listAgents()).toEqual([{ name: "t1-writer", paneId: ws.paneId, tabId: ws.tabId, status: "idle" }]);
    expect((await afd.startAgent("x", "claude", ws.paneId, [])).ok).toBe(false); // one runs there already
    expect((await afd.processes(ws.paneId)).some((x) => x.argv[0] === "claude-fake")).toBe(true);

    // a command is not typed into a program: its Enter would answer what that program shows
    expect(afd.runInPane(ws.paneId, "echo no")).rejects.toThrow("claude-fake runs there");
    // by its name: typed, sent; the turn is seen, and its end
    await afd.prompt("t1-writer", "count them");
    const status = async () => (await afd.snapshot()).panes[0]!.agentStatus;
    expect(await until(async () => (await status()) === "working")).toBe(true);
    expect(await until(async () => (await status()) === "done")).toBe(true);
    expect(await afd.readScreen(ws.paneId)).toContain("did: count them");
    expect((await afd.snapshot()).workspaces[0]).toMatchObject({ label: "proj", agentStatus: "done" });

    // its own hook says a turn began, before its screen shows it; then that it ended; then that it needs a permission
    afd.reportAgentState(ws.paneId, "claude", "working");
    expect(await status()).toBe("working");
    afd.reportAgentState(ws.paneId, "claude", "done");
    expect(await status()).toBe("done");
    afd.reportAgentState(ws.paneId, "claude", "blocked");
    expect(await status()).toBe("blocked");
    // ... while its screen stays as it is, and its input box is not what it shows
    await Bun.sleep(1600);
    expect(await status()).not.toBe("blocked");
    expect(claudeHookState("Notification", "Claude needs your permission to use Bash")).toBe("blocked");
    expect(claudeHookState("Notification", "Claude is waiting for your input")).toBeUndefined();
    expect([claudeHookState("UserPromptSubmit"), claudeHookState("Stop"), claudeHookState("PreToolUse")]).toEqual(["working", "done", undefined]);

    // its end (Ctrl+D ends the stand-in): the pane is a shell again, and stays
    await afd.sendKeys(ws.paneId, ["ctrl+d"]);
    expect(await until(async () => !(await afd.snapshot()).panes[0]!.agent)).toBe(true);
    p = (await afd.snapshot()).panes[0]!;
    expect([p.agentName, p.agentStatus]).toEqual([undefined, "unknown"]);
    expect(await afd.paneExists(ws.paneId)).toBe(true);
  }, 60_000);

  test("a terminal stream: everything so far, then the pane's own output; lifecycle events; machines kept in a file", async () => {
    const { afd, cwd } = await setup();
    let events = 0;
    const off = afd.watchLifecycle(() => events++);
    const ws = await afd.createWorkspace("proj", cwd);
    await afd.runInPane(ws.paneId, "echo before-attach");
    expect(await until(async () => (await afd.readScreen(ws.paneId)).includes("\nbefore-attach"))).toBe(true);
    const frames: { full: boolean; raw?: boolean; text: string; width: number }[] = [];
    let closed: string | undefined;
    const t = afd.openTerminal(ws.paneId, "control", 90, 24, { frame: (f) => frames.push({ full: f.full, raw: f.raw, width: f.width, text: Buffer.from(f.bytes, "base64").toString("utf8") }), closed: (reason) => (closed = reason ?? "closed") });
    expect(await until(() => frames.length > 0)).toBe(true);
    expect(frames[0]).toMatchObject({ full: true, raw: true, width: 90 });
    expect(frames[0]!.text).toContain("before-attach");
    t.input("echo typed-$((1+1))\r");
    expect(await until(() => frames.slice(1).some((f) => !f.full && f.text.includes("typed-2")))).toBe(true);
    const split = await afd.splitPane(ws.paneId, "right", undefined, {});
    expect((await afd.exportLayout(ws.tabId)).root).toMatchObject({ type: "split", direction: "right", second: { type: "pane", paneId: split.paneId } });
    await afd.closePane(ws.paneId);
    expect(await until(() => closed !== undefined)).toBe(true);
    expect(events).toBeGreaterThan(0);
    off();
    expect(await afd.savedMachines()).toEqual([]);
  }, 60_000);
});

describe("afd next to the Herdr used before it", () => {
  test("both are shown as one machine; new workspaces go to afd; each pane is driven by its own backend", async () => {
    const { afd, cwd } = await setup();
    const old = new FakeBackend();
    const was = await old.createWorkspace("old-proj", cwd);
    await old.startAgent("lead", "claude", was.paneId, []);
    const dual = new DualBackend(afd, old);
    const ws = await dual.createWorkspace("new-proj", cwd);
    expect(ws.paneId).toStartWith("w_");
    const s = await dual.snapshot();
    expect(s.workspaces.map((w) => [w.label, w.number])).toEqual([["old-proj", 1], ["new-proj", 2]]);
    expect(s.panes.map((p) => p.id).sort()).toEqual([was.paneId, ws.paneId].sort());
    expect(Object.keys(s.layoutSigs).sort()).toEqual([was.tabId, ws.tabId].sort());
    // by id, and by an agent's name
    await dual.prompt("lead", "hello old");
    expect(old.prompts).toEqual([{ name: "lead", text: "hello old" }]);
    const tab = await dual.createTab(was.workspaceId, cwd, "more", {});
    expect(old.tabs.has(tab.tabId)).toBe(true);
    await dual.runInPane(ws.paneId, "echo on-afd");
    expect(await until(async () => (await dual.readScreen(ws.paneId)).includes("\non-afd"))).toBe(true);
    expect((await dual.exportLayout(ws.tabId)).root).toEqual({ type: "pane", paneId: ws.paneId });
    expect((await dual.listAgents()).map((a) => a.name)).toEqual(["lead"]);
    await dual.closePane(was.paneId);
    expect((await dual.snapshot()).panes.some((p) => p.id === was.paneId)).toBe(false);

    // the old one never answered: afd alone. Seen once and then failing: an error, not "no panes"
    const gone = new FakeBackend();
    gone.snapshot = async () => {
      throw new Error("no Herdr");
    };
    const alone = new DualBackend(afd, gone);
    expect((await alone.snapshot()).workspaces.map((w) => w.label)).toEqual(["new-proj"]);
    old.snapshot = async () => {
      throw new Error("Herdr hangs");
    };
    expect(dual.snapshot()).rejects.toThrow("Herdr hangs");
  }, 60_000);
});
