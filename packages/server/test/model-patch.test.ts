import { describe, expect, test } from "bun:test";
import { type HPane, type ModelState, ModelDiffer, applyModelPatch } from "@af/core";

const pane = (id: string, over: Partial<HPane> = {}): HPane => ({ machine: "local", id, tabId: "w1:t1", workspaceId: "w1", agentStatus: "idle", cwd: "/p", ...over });
const state = (panes: HPane[], over: Partial<ModelState> = {}): ModelState => ({
  model: { machines: [{ id: "local", label: "Local", target: "local", local: true, state: "online" }], workspaces: [{ machine: "local", id: "w1", label: "proj", number: 1, agentStatus: "idle" }], tabs: [{ id: "w1:t1", workspaceId: "w1", label: "1", number: 1 }], panes, layouts: { "w1:t1": { tabId: "w1:t1", root: { type: "pane", paneId: "w1:p1" }, zoomed: false } } },
  views: {},
  queue: {},
  dispatchers: [],
  archived: [],
  ...over,
});
const EMPTY: ModelState = { model: { machines: [], workspaces: [], tabs: [], panes: [], layouts: {} }, views: {}, queue: {}, dispatchers: [], archived: [] };

describe("the model goes to a page once, then only what changed", () => {
  test("a patch names the entities that changed; applying it keeps the others the same objects", () => {
    const d = new ModelDiffer();
    const s1 = state([pane("w1:p1"), pane("w1:p2")]);
    const first = d.diff(s1)!;
    expect([first.base, first.rev]).toEqual([0, 1]);
    let page = applyModelPatch(EMPTY, first);
    expect(page).toEqual(s1);
    expect(d.diff(state([pane("w1:p1"), pane("w1:p2")]))).toBeUndefined(); // the same again: nothing to send

    // one pane's status changes, a message is queued for it
    const s2 = state([pane("w1:p1"), pane("w1:p2", { agentStatus: "working" })], { queue: { "w1:p2": [{ id: "q1", body: "hi", files: [], at: "t" }] } });
    const p2 = d.diff(s2)!;
    expect(p2).toEqual({ base: 1, rev: 2, panes: { set: [s2.model.panes[1]!] }, queue: { set: { "w1:p2": s2.queue["w1:p2"]! } } });
    const before = page;
    page = applyModelPatch(page, p2);
    expect(page).toEqual(s2);
    expect(page.model.panes[0]).toBe(before.model.panes[0]!); // untouched: the same object
    expect(page.model.panes[1]).not.toBe(before.model.panes[1]!);
    expect(page.model.workspaces).toBe(before.model.workspaces);
    expect(page.views).toBe(before.views);

    // a pane closes, one opens in front, the queue empties, an agent is archived: order and removals
    const s3 = state([pane("w1:p3"), pane("w1:p2", { agentStatus: "working" })], { archived: [{ id: "a1", agent: "claude", label: "x", cwd: "/p", machine: "local", workspace: "w1", workspaceLabel: "proj", at: "t", reason: "by you" }] });
    const p3 = d.diff(s3)!;
    expect(p3.panes).toEqual({ set: [s3.model.panes[0]!], order: ["w1:p3", "w1:p2"] });
    expect(p3.queue).toEqual({ del: ["w1:p2"] });
    expect(p3.archived).toHaveLength(1);
    const kept = page.model.panes[1]!;
    page = applyModelPatch(page, p3);
    expect(page).toEqual(s3);
    expect(page.model.panes[1]).toBe(kept);
  });

  test("a page that connects later starts from the whole model at the differ's revision", () => {
    const d = new ModelDiffer();
    d.diff(state([pane("w1:p1")]));
    const now = state([pane("w1:p1", { agentStatus: "done" })]);
    d.diff(now); // sent to the pages connected already
    expect(d.rev).toBe(2);
    expect(d.diff(now)).toBeUndefined(); // the new page got `now` whole: its next patch has base 2
    expect(d.diff(state([pane("w1:p1")]))).toMatchObject({ base: 2, rev: 3 });
  });
});
