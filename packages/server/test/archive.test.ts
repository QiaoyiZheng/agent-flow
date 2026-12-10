import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARCHIVE_PREFIX, herdrMemberName, replayTeam } from "@af/core";
import { makeTranscriptAccess } from "../src/access.ts";
import { DEFAULT_CONFIG } from "../src/agents.ts";
import { makeHandler } from "../src/api.ts";
import { Archive, archiveRoutes } from "../src/archive.ts";
import { Routes } from "../src/routes.ts";
import { PlaybookLibrary } from "../src/playbooks.ts";
import type { SleepRecord } from "../src/sleep.ts";
import { Teams } from "../src/teams.ts";
import type { Peek } from "../src/transcripts/peek.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeBackend } from "./fake.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = (p: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), p)));
  dirs.push(d);
  return d;
};
const SKILL = join(import.meta.dir, "../../skill");
const ID = "31ae5ea6-0c5f-429a-b14e-2be8f16545f0";
const BOX = (text = "") => `⏺ done\n${"─".repeat(40)}\n❯\u00a0${text}\n${"─".repeat(40)}\n  ⏵⏵ auto mode on (shift+tab to cycle)`;

async function setup() {
  const home = tmp("af-archive-home-");
  const cwd = tmp("af-archive-proj-");
  const backend = new FakeBackend();
  const w = new Workspaces({ home, backend, paneEnv: () => ({}) });
  await w.start(60_000);
  const replies = new Map<string, Peek>();
  const o = new Teams({ home, backend, w, sock: "/s", binDir: "/af/bin", protocolDir: SKILL, config: DEFAULT_CONFIG, playbooks: new PlaybookLibrary(join(SKILL, "playbooks"), join(home, "playbooks")), peek: async (pane) => replies.get(pane), settleMs: 0, noSubmitMs: 0 });
  o.load();
  const access = makeTranscriptAccess(o, w);
  const ws = await backend.createWorkspace("proj", cwd);
  await backend.startAgent("lead", "claude", ws.paneId, []);
  await w.refresh();
  // stopping an agent, as sleep.ts does it once its checks pass: what starts it again
  const slept: string[] = [];
  const sleeper = {
    sleepPane: async (pane: string, reason = ""): Promise<SleepRecord> => {
      const p = w.model.panes.find((x) => x.id === pane)!;
      slept.push(pane);
      return { pane, agent: p.agent!, name: p.agentName, bin: p.agent!, args: ["--session-id", ID], cwd: p.cwd, status: p.agentStatus, session: { id: ID }, since: new Date().toISOString(), reason };
    },
  };
  const archive = new Archive(w, o, sleeper, home);
  o.opts.archive = (pane, reason) => archive.archive(pane, reason);
  o.opts.restore = (id) => archive.restore(id, { start: false });
  access.setArchive((id) => archive.source(id));
  const h = makeHandler(o, w, backend, access, undefined, undefined, undefined, new Routes().add(archiveRoutes(archive, w, o)));
  const call = async (path: string, body: object, method: "POST" | "GET" = "POST") => {
    const url = method === "GET" ? `http://af${path}?${new URLSearchParams(body as Record<string, string>)}` : `http://af${path}`;
    const r = await h(new Request(url, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? JSON.stringify(body) : undefined }));
    return { status: r.status, body: (await r.json()) as any };
  };
  const step = async () => {
    for (let i = 0; i < 2; i++) {
      await w.refresh();
      await o.flush();
    }
  };
  const turn = async (herdr: string) => {
    backend.set(herdr, "working");
    await step();
    await Bun.sleep(5);
    backend.set(herdr, "idle");
    await step();
  };
  const typed = (pane: string) => backend.prompts.filter((p) => p.name === pane).map((p) => p.text);
  return { home, cwd, backend, w, o, access, archive, ws, call, step, turn, typed, replies, slept, lead: ws.paneId };
}

/** A session started with af task that has finished and whose result was taken: nothing left to do. */
async function finishedMember(s: Awaited<ReturnType<typeof setup>>, name = "counter") {
  const r = await s.call("/task", { callerPane: s.lead, kind: "claude", task: "count them", name });
  await s.step();
  const team = r.body.team as string;
  const pane = s.o.get(team).members[name]!.paneId!;
  s.replies.set(pane, { reply: "There are 4." });
  await s.turn(herdrMemberName(team, name));
  await s.call("/team/take", { callerPane: s.lead });
  await s.step();
  return { team, pane };
}

describe("a finished session is archived: its pane closes, what starts it again is kept", () => {
  test("by itself once it has been idle long enough; not while its result waits, not one the user talks with", async () => {
    const s = await setup();
    const r = await s.call("/task", { callerPane: s.lead, kind: "claude", task: "count them", name: "counter" });
    await s.step();
    const team = r.body.team as string;
    const pane = s.o.get(team).members.counter!.paneId!;
    s.archive.setSettings({ minutes: 0.0001 });
    s.replies.set(pane, { reply: "There are 4." });
    await s.turn(herdrMemberName(team, "counter"));
    await Bun.sleep(20);
    // its result is in the lead's queue, not taken yet: it stays
    expect(await s.archive.tick()).toEqual([]);
    await s.call("/team/take", { callerPane: s.lead });
    await s.step();
    // the user pressed keys in its terminal just now: it stays
    s.w.noteTyped(pane);
    expect(await s.archive.tick()).toEqual([]);
    (s.w as any).typedAt.delete(pane);
    // turned off: it stays
    s.archive.setSettings({ enabled: false });
    expect(await s.archive.tick()).toEqual([]);
    s.archive.setSettings({ enabled: true });

    expect(await s.archive.tick()).toEqual([pane]);
    expect(s.slept).toEqual([pane]);
    await s.step();
    expect(s.w.model.panes.some((p) => p.id === pane)).toBe(false);
    const m = s.o.get(team).members.counter!;
    expect(m.status).toBe("exited");
    expect(m.archived).toBeString();
    // its manager is not told it exited
    expect(s.o.get(team).queue.filter((q) => q.kind === "exited")).toEqual([]);
    const [a] = s.archive.list();
    expect(a).toMatchObject({ id: m.archived, agent: "claude", label: "counter", title: "count them", team, member: "counter", workspace: s.ws.workspaceId, workspaceLabel: "proj", machine: "local", reason: "idle 0.0001 min" });
    // saved: a restart keeps it, and its settings
    const again = new Archive(s.w, s.o, { sleepPane: async () => { throw new Error("unused"); } }, s.home);
    expect(again.list()).toEqual(s.archive.list());
    expect(again.settings).toEqual({ enabled: true, minutes: 0.0001 });
    expect(JSON.parse(readFileSync(join(s.home, "settings.json"), "utf8")).archive).toEqual({ enabled: true, minutes: 0.0001 });
    // the team's events replay to the same state
    const events = readFileSync(join(s.home, "teams", team, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(replayTeam(events).members.counter).toMatchObject({ status: "exited", archived: m.archived });
    s.w.stop();
  });

  test("work given to an archived member brings it back in a new tab, and starts it on its conversation", async () => {
    const s = await setup();
    const { team, pane } = await finishedMember(s);
    await s.call("/archive", { callerPane: s.lead, pane: "counter" });
    await s.step();
    expect(s.o.get(team).members.counter!.archived).toBeString();
    const tabsBefore = s.w.model.tabs.length;

    const r = await s.call("/task", { callerPane: s.lead, to: "counter", task: "count them again" });
    expect(r.status).toBe(200);
    const m = s.o.get(team).members.counter!;
    expect(m.archived).toBeUndefined();
    expect(m.paneId).not.toBe(pane);
    expect(s.archive.list()).toEqual([]);
    // a tab in the lead's workspace, the agent shown there as stopped until the work is typed in
    let p = s.w.model.panes.find((x) => x.id === m.paneId)!;
    expect(s.w.model.tabs.length).toBe(tabsBefore + 1);
    expect([p.workspaceId, p.agent, !!p.asleep]).toEqual([s.ws.workspaceId, "claude", true]);
    await s.step();
    // started under its name with the flags it had, on its conversation; then given the work
    expect(s.backend.panes.get(m.paneId!)!.agent).toMatchObject({ name: herdrMemberName(team, "counter"), args: ["--resume", ID] });
    expect(s.typed(m.paneId!).at(-1)).toContain("count them again");
    p = s.w.model.panes.find((x) => x.id === m.paneId)!;
    expect(p.asleep).toBeUndefined();
    // and it goes on as before: its next result reaches the lead's queue
    s.replies.set(m.paneId!, { reply: "Still 4." });
    await s.turn(herdrMemberName(team, "counter"));
    expect(s.o.get(team).queue.at(-1)).toMatchObject({ kind: "turn", from: "counter" });
    s.w.stop();
  });

  test("closing idle sessions archives them; one that cannot be started again is closed as before", async () => {
    const s = await setup();
    const a = await finishedMember(s, "one");
    const b = await finishedMember(s, "two");
    const real = s.o.opts.archive!;
    s.o.opts.archive = async (pane, reason) => {
      if (pane === b.pane) throw new Error("its conversation is not known");
      return real(pane, reason);
    };
    const r = await s.call("/idle/close", { panes: [a.pane, b.pane] });
    expect(r.body.closed.sort()).toEqual([a.pane, b.pane].sort());
    await s.step();
    expect(s.w.model.panes.some((p) => p.id === a.pane || p.id === b.pane)).toBe(false);
    expect(s.archive.list().map((x) => x.label)).toEqual(["one"]);
    expect(s.o.get(a.team).members.two).toMatchObject({ status: "exited" });
    expect(s.o.get(a.team).members.two!.archived).toBeUndefined();
    s.w.stop();
  });
});

describe("any agent can be archived by the user, and restored", () => {
  test("a stopped agent: its conversation stays readable; restore opens a tab in its workspace and starts it", async () => {
    const s = await setup();
    const tab = await s.backend.createTab(s.ws.workspaceId, s.cwd, "notes", {});
    s.backend.panes.get(tab.paneId)!.agent = { name: "", kind: "claude", args: [], status: "done" };
    await s.w.refresh();
    const transcript = join(s.home, `${ID}.jsonl`);
    writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n");
    const child = Bun.spawn(["sleep", "60"]);
    s.backend.onKeys = (_t, keys) => {
      if (keys.includes("ctrl+c")) {
        child.kill();
        s.backend.panes.get(tab.paneId)!.agent = undefined;
      }
    };
    await s.w.putToSleep({ pane: tab.paneId, agent: "claude", bin: "claude", args: ["--session-id", ID], cwd: s.cwd, status: "done", session: { id: ID }, source: { agent: "claude", path: transcript, how: "session" }, since: new Date().toISOString(), reason: "idle 8 h" }, child.pid);
    await s.w.refresh();

    const r = await s.call("/archive", { pane: tab.paneId });
    expect(r.status).toBe(200);
    expect(s.slept).toEqual([]); // stopped already: not stopped again
    const id = r.body.archived.id as string;
    expect(r.body.archived).toMatchObject({ agent: "claude", workspaceLabel: "proj", reason: "by you" });
    await s.w.refresh();
    expect(s.w.model.panes.some((p) => p.id === tab.paneId)).toBe(false);
    expect(s.w.asleepRecord(tab.paneId)).toBeUndefined();
    // its conversation, read without a pane
    expect(await s.access.resolve(`${ARCHIVE_PREFIX}${id}`)).toEqual({ source: { agent: "claude", path: transcript, how: "session" } });
    expect(s.access.fsFor(`${ARCHIVE_PREFIX}${id}`).remote).toBe(false);
    expect((await s.call("/archive", {}, "GET")).body.agents.map((x: any) => x.id)).toEqual([id]);

    const run = s.backend.runInPane.bind(s.backend);
    s.backend.runInPane = async (pane, cmd) => {
      await run(pane, cmd);
      s.backend.panes.get(pane)!.agent = { name: "", kind: "claude", args: [], status: "idle" };
      s.backend.screens.set(pane, BOX());
    };
    const back = await s.call("/archive/restore", { ref: id });
    expect(back.status).toBe(200);
    const p = s.w.model.panes.find((x) => x.id === back.body.paneId)!;
    expect([p.workspaceId, p.agent, p.asleep]).toEqual([s.ws.workspaceId, "claude", undefined]);
    expect(s.backend.panes.get(p.id)!.typed).toEqual([`cd '${s.cwd}' && 'claude' '--resume' '${ID}'`]);
    expect(s.archive.list()).toEqual([]);
    expect(await s.access.resolve(`${ARCHIVE_PREFIX}${id}`)).toEqual({ reason: "this agent is not in the archive any more" });
    expect((await s.call("/archive/restore", { ref: id })).status).toBe(404);
    s.w.stop();
  }, 30_000);

  test("not a session whose own sessions still run; forgetting one drops only the record", async () => {
    const s = await setup();
    const { team } = await finishedMember(s);
    const r = await s.call("/archive", { pane: s.lead });
    expect(r.status).toBe(409);
    expect(r.body.error.message).toContain("sessions it started still run (counter)");
    expect(s.slept).toEqual([]);
    const a = (await s.call("/archive", { callerPane: s.lead, pane: "counter" })).body.archived;
    expect((await s.call("/archive/remove", { ref: a.id })).body).toMatchObject({ removed: a.id });
    expect(s.archive.list()).toEqual([]);
    // gone from the archive: work for it is refused, as for any session that exited
    const again = await s.call("/task", { callerPane: s.lead, to: "counter", task: "more" });
    expect(again.status).not.toBe(200);
    expect(s.o.get(team).members.counter!.status).toBe("exited");
    s.w.stop();
  });
});
