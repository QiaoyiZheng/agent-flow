import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.ts";
import { keyBytes } from "../src/keys.ts";

const dirs: string[] = [];
const daemons: Daemon[] = [];
afterAll(() => {
  for (const d of daemons) for (const p of (d as any).panes.values()) (d as any).removePane(p, "test over");
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "afd-")));
  dirs.push(d);
  return d;
};

/** A client on a daemon, in process: requests, and what the daemon pushes. */
function client(d: Daemon) {
  const pushed: any[] = [];
  const waiting = new Map<number, (m: any) => void>();
  let n = 0;
  let buf = "";
  const c = d.connect((text) => {
    buf += text;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.id !== undefined && waiting.has(m.id)) waiting.get(m.id)!(m);
      else pushed.push(m);
    }
  });
  const call = (m: string, p: object = {}) =>
    new Promise<any>((res, rej) => {
      const id = ++n;
      waiting.set(id, (r) => (r.e ? rej(new Error(`${r.e.code}: ${r.e.message}`)) : res(r.r)));
      c.data(Buffer.from(JSON.stringify({ id, m, p }) + "\n"));
    });
  const streamText = (sid: string) => pushed.filter((m) => m.s === sid && m.t === "data").map((m) => Buffer.from(m.b, "base64").toString("utf8")).join("");
  return { call, pushed, streamText, close: c.close };
}

const until = async (f: () => boolean | Promise<boolean>, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40)) if (await f()) return true;
  return false;
};

function start(dir = tmp()) {
  const d = new Daemon(dir);
  daemons.push(d);
  return { d, dir, ...client(d) };
}

describe("keys", () => {
  test("logical keys become the bytes a terminal sends", () => {
    expect(["esc", "enter", "ctrl+c", "ctrl+d", "up", "shift+tab", "backspace", "1", "ctrl+u"].map((k) => keyBytes(k))).toEqual(["\x1b", "\r", "\x03", "\x04", "\x1b[A", "\x1b[Z", "\x7f", "1", "\x15"]);
    expect(keyBytes("up", true)).toBe("\x1bOA");
  });
});

describe("a pane is a shell on a terminal", () => {
  test("a workspace with its first pane; what is typed runs; the screen is read; the folder and the processes are known", async () => {
    const { call, d } = start();
    const cwd = tmp();
    const ws = await call("workspace.create", { label: "proj", cwd, env: { AF_TEST_VAR: "hello-env" } });
    expect(ws).toMatchObject({ workspaceId: "w_1", tabId: "w_1:t1", paneId: "w_1:p1" });
    const read = async (source = "visible") => (await call("pane.read", { pane: ws.paneId, source, lines: 50 })).text as string;
    await call("pane.run", { pane: ws.paneId, command: "echo $AF_TEST_VAR-$AF_PANE_ID-$TERM_PROGRAM; stty size" });
    expect(await until(async () => /hello-env-w_1:p1-agent-flow\n40 120/.test(await read()))).toBe(true);
    // a long command goes through a file the shell reads in place
    await call("pane.run", { pane: ws.paneId, command: `echo ${"x".repeat(900)} | wc -c` });
    expect(await until(async () => /\b901\b/.test(await read()))).toBe(true);
    // a line longer than the screen is one line again when read as recent output
    await call("pane.run", { pane: ws.paneId, command: `printf '%s\\n' ${"wrapped-".repeat(30)}end` });
    expect(await until(async () => (await read("recent")).split("\n").includes(`${"wrapped-".repeat(30)}end`))).toBe(true);
    // something in front: its process, its folder, and the bottom of its screen
    await call("pane.run", { pane: ws.paneId, command: "cd /tmp && sleep 30" });
    let snap: any;
    expect(await until(async () => ((snap = (await call("snapshot")).panes[0]), snap.foreground.some((f: any) => f.argv[0] === "sleep")), 5000)).toBe(true);
    expect(snap.shellPid).toBeGreaterThan(1);
    expect(snap.tail).toContain("sleep 30");
    expect(await until(async () => /\/tmp$/.test((await call("snapshot")).panes[0].cwd), 5000)).toBe(true);
    await call("pane.keys", { pane: ws.paneId, keys: ["ctrl+c"] });
    expect(await until(async () => (await call("snapshot")).panes[0].tail === undefined, 5000)).toBe(true);
    // the colours of a row, each attribute its own sequence
    await call("pane.run", { pane: ws.paneId, command: "clear; printf '\\033[2mdim\\033[0m \\033[1;31mred\\033[0m\\n'" });
    expect(await until(async () => (await call("pane.read", { pane: ws.paneId, ansi: true })).text.includes("\x1b[0m\x1b[2mdim\x1b[0m \x1b[0m\x1b[1m\x1b[31mred\x1b[0m"))).toBe(true);
    // a no-break space at the end of a row is text, not padding (claude's empty prompt is "❯" and one of them)
    await call("pane.run", { pane: ws.paneId, command: "clear; printf 'P\\302\\240\\n'" });
    expect(await until(async () => (await call("pane.read", { pane: ws.paneId, ansi: true })).text.split("\n").includes("P\u00a0"))).toBe(true);
    expect((await call("pane.read", { pane: ws.paneId })).text.split("\n")).toContain("P\u00a0");
    void d;
  }, 30_000);

  test("splits, ratios, tabs and closing; the shell's exit closes its pane", async () => {
    const { call, pushed } = start();
    const ws = await call("workspace.create", { label: "proj", cwd: tmp() });
    await call("subscribe");
    const b = await call("pane.split", { pane: ws.paneId, direction: "right" });
    const c = await call("pane.split", { pane: b.paneId, direction: "down", ratio: 0.3 });
    await call("layout.ratio", { tab: ws.tabId, path: [], ratio: 0.6 });
    let s = await call("snapshot");
    expect(s.tabs[0].root).toEqual({ type: "split", direction: "right", ratio: 0.6, first: { type: "pane", paneId: "w_1:p1" }, second: { type: "split", direction: "down", ratio: 0.3, first: { type: "pane", paneId: b.paneId }, second: { type: "pane", paneId: c.paneId } } });
    const tab = await call("tab.create", { workspace: ws.workspaceId, cwd: tmp(), label: "notes" });
    await call("tab.rename", { tab: tab.tabId, label: "notes 2" });
    await call("workspace.rename", { workspace: ws.workspaceId, label: "renamed" });
    await call("pane.name", { pane: c.paneId, name: "t1-writer" });
    s = await call("snapshot");
    expect(s.workspaces[0]).toMatchObject({ label: "renamed" });
    expect(s.tabs.map((t: any) => [t.label, t.number])).toEqual([["1", 1], ["notes 2", 2]]);
    expect(s.panes.find((p: any) => p.id === c.paneId).agentName).toBe("t1-writer");
    await call("pane.close", { pane: b.paneId });
    // exit in the shell: the pane goes, the split with it
    await call("pane.run", { pane: c.paneId, command: "exit" });
    expect(await until(async () => (await call("snapshot")).panes.length === 2)).toBe(true);
    s = await call("snapshot");
    expect(s.tabs[0].root).toEqual({ type: "pane", paneId: "w_1:p1" });
    expect(pushed.some((m) => m.ev === "changed")).toBe(true);
    await call("tab.close", { tab: tab.tabId });
    await call("workspace.close", { workspace: ws.workspaceId });
    expect(await call("snapshot")).toEqual({ workspaces: [], tabs: [], panes: [] });
    expect(call("pane.read", { pane: "w_1:p1" })).rejects.toThrow("pane_not_found");
  }, 30_000);
});

describe("a viewer gets the screen so far, then the pane's own output", () => {
  test("history before it attached is in its snapshot; it sizes the terminal; its keys are typed; a second viewer watches", async () => {
    const { call, streamText, pushed } = start();
    const ws = await call("workspace.create", { label: "proj", cwd: tmp() });
    await call("pane.run", { pane: ws.paneId, command: "for i in $(seq 1 120); do echo line-$i; done" });
    expect(await until(async () => (await call("pane.read", { pane: ws.paneId })).text.includes("line-120"))).toBe(true);
    const r = await call("attach", { sid: "v1", pane: ws.paneId, mode: "control", cols: 90, rows: 20 });
    expect(r).toEqual({ cols: 90, rows: 20 });
    const first = pushed.find((m) => m.s === "v1");
    expect(first).toMatchObject({ t: "data", full: true, cols: 90, rows: 20 });
    // scrolled-off lines are there: the viewer keeps the scrollback
    expect(streamText("v1")).toContain("line-3\r\n");
    expect(streamText("v1")).toContain("line-120");
    await call("attach", { sid: "v2", pane: ws.paneId, mode: "observe", cols: 200, rows: 50 });
    await call("stream.input", { sid: "v1", text: "stty size; echo typed-$((40+2))\r" });
    expect(await until(() => /20 90/.test(streamText("v1")) && /typed-42/.test(streamText("v1")))).toBe(true);
    expect(streamText("v2")).toContain("typed-42");
    // an observer neither types nor sizes
    await call("stream.input", { sid: "v2", text: "echo no\r" });
    await call("stream.resize", { sid: "v2", cols: 60, rows: 10 });
    await call("stream.resize", { sid: "v1", cols: 100, rows: 30 });
    expect((await call("snapshot")).panes[0]).toMatchObject({ cols: 100, rows: 30 });
    await call("stream.close", { sid: "v1" });
    await call("pane.close", { pane: ws.paneId });
    expect(pushed.some((m) => m.s === "v2" && m.t === "closed")).toBe(true);
    expect(pushed.some((m) => m.s === "v1" && m.t === "closed")).toBe(false);
  }, 30_000);
});

describe("after the daemon restarts", () => {
  test("the same workspaces, tabs and panes come back with new shells in their folders, and their screens' history", async () => {
    const a = start();
    const cwd = tmp();
    const ws = await a.call("workspace.create", { label: "proj", cwd });
    const split = await a.call("pane.split", { pane: ws.paneId, direction: "down" });
    await a.call("pane.name", { pane: split.paneId, name: "t1-writer" });
    await a.call("pane.run", { pane: ws.paneId, command: "echo before-the-restart" });
    expect(await until(async () => (await a.call("pane.read", { pane: ws.paneId })).text.includes("\nbefore-the-restart"))).toBe(true);
    const before = await a.call("snapshot");
    (a.d as any).saveSnaps();
    (a.d as any).saveNow();
    for (const p of [...(a.d as any).panes.values()]) {
      p.proc && process.kill(p.proc.pid, "SIGKILL");
      p.proc = undefined;
    }
    (a.d as any).panes.clear();

    const b = start(a.dir);
    const after = await b.call("snapshot");
    expect(after.tabs).toEqual(before.tabs);
    expect(after.panes.map((p: any) => [p.id, p.agentName])).toEqual([[ws.paneId, undefined], [split.paneId, "t1-writer"]]);
    expect(after.panes[0].shellPid).not.toBe(before.panes[0].shellPid);
    const text = (await b.call("pane.read", { pane: ws.paneId, source: "recent", lines: 40 })).text as string;
    expect(text).toContain("before-the-restart");
    expect(text).toContain("restored after a restart");
    // ids go on from where they were
    expect((await b.call("pane.split", { pane: ws.paneId, direction: "right" })).paneId).toBe("w_1:p3");
    await b.call("pane.run", { pane: ws.paneId, command: "pwd" });
    expect(await until(async () => (await b.call("pane.read", { pane: ws.paneId })).text.includes(`\n${cwd}`))).toBe(true);
  }, 30_000);
});
