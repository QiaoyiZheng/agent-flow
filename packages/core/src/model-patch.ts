// The model the server shows the UI (machines, workspaces, tabs, panes, layouts, viewers, queued messages, archived
// agents) and its changes. A page gets the whole model once ("herdr"), then only what changed ("herdr.patch"), by
// entity. Applying a patch keeps every unchanged entity the same object, so a view of one pane is drawn again only
// when that pane changed.

import type { ArchivedAgent, HLayout, HMachine, HPane, HTab, HWorkspace, HerdrModel, QueuedMessage, ViewRec } from "./protocol.ts";

export interface ModelState {
  model: HerdrModel;
  views: Record<string, ViewRec>;
  queue: Record<string, QueuedMessage[]>;
  dispatchers: string[];
  archived: ArchivedAgent[];
}

/** A list of entities with ids: the ones that changed or are new, and the ids in order when the order or the members changed. */
export interface ListPatch<T> {
  set?: T[];
  order?: string[];
}

export interface RecordPatch<T> {
  set?: Record<string, T>;
  del?: string[];
}

export interface ModelPatchBody {
  machines?: ListPatch<HMachine>;
  workspaces?: ListPatch<HWorkspace>;
  tabs?: ListPatch<HTab>;
  panes?: ListPatch<HPane>;
  layouts?: RecordPatch<HLayout>;
  views?: RecordPatch<ViewRec>;
  queue?: RecordPatch<QueuedMessage[]>;
  dispatchers?: string[];
  archived?: ArchivedAgent[];
}

/** rev: the model's revision after this patch; base: the revision it applies to. */
export interface ModelPatch extends ModelPatchBody {
  rev: number;
  base: number;
}

type Strs = Map<string, string>;

/** Remembers the model it saw last (as text per entity) and says what changed since. */
export class ModelDiffer {
  rev = 0;
  private lists: Record<"machines" | "workspaces" | "tabs" | "panes", { order: string; strs: Strs }> = { machines: { order: "", strs: new Map() }, workspaces: { order: "", strs: new Map() }, tabs: { order: "", strs: new Map() }, panes: { order: "", strs: new Map() } };
  private records: Record<"layouts" | "views" | "queue", Strs> = { layouts: new Map(), views: new Map(), queue: new Map() };
  private dispatchers = "";
  private archived = "";

  private list<T extends { id: string }>(name: keyof ModelDiffer["lists"], next: T[]): ListPatch<T> | undefined {
    const was = this.lists[name];
    const strs: Strs = new Map();
    const set: T[] = [];
    for (const x of next) {
      const s = JSON.stringify(x);
      strs.set(x.id, s);
      if (was.strs.get(x.id) !== s) set.push(x);
    }
    const order = next.map((x) => x.id).join("\n");
    const moved = order !== was.order;
    this.lists[name] = { order, strs };
    if (!set.length && !moved) return undefined;
    return { ...(set.length ? { set } : {}), ...(moved ? { order: next.map((x) => x.id) } : {}) };
  }

  private record<T>(name: keyof ModelDiffer["records"], next: Record<string, T>): RecordPatch<T> | undefined {
    const was = this.records[name];
    const strs: Strs = new Map();
    const set: Record<string, T> = {};
    let any = false;
    for (const [k, v] of Object.entries(next)) {
      const s = JSON.stringify(v);
      strs.set(k, s);
      if (was.get(k) !== s) (set[k] = v), (any = true);
    }
    const del = [...was.keys()].filter((k) => !strs.has(k));
    this.records[name] = strs;
    if (!any && !del.length) return undefined;
    return { ...(any ? { set } : {}), ...(del.length ? { del } : {}) };
  }

  /** What changed since the last call (the first call: everything); undefined when nothing did. */
  diff(next: ModelState): ModelPatch | undefined {
    const body: ModelPatchBody = {};
    const put = <K extends keyof ModelPatchBody>(k: K, v: ModelPatchBody[K] | undefined) => {
      if (v !== undefined) body[k] = v;
    };
    put("machines", this.list("machines", next.model.machines));
    put("workspaces", this.list("workspaces", next.model.workspaces));
    put("tabs", this.list("tabs", next.model.tabs));
    put("panes", this.list("panes", next.model.panes));
    put("layouts", this.record("layouts", next.model.layouts));
    put("views", this.record("views", next.views));
    put("queue", this.record("queue", next.queue));
    const d = JSON.stringify(next.dispatchers);
    if (d !== this.dispatchers) (this.dispatchers = d), (body.dispatchers = next.dispatchers);
    const a = JSON.stringify(next.archived);
    if (a !== this.archived) (this.archived = a), (body.archived = next.archived);
    if (!Object.keys(body).length) return undefined;
    const base = this.rev;
    return { ...body, base, rev: ++this.rev };
  }
}

function applyList<T extends { id: string }>(was: T[], p: ListPatch<T> | undefined): T[] {
  if (!p) return was;
  const by = new Map(was.map((x) => [x.id, x]));
  for (const x of p.set ?? []) by.set(x.id, x);
  const order = p.order ?? was.map((x) => x.id);
  return order.flatMap((id) => (by.has(id) ? [by.get(id)!] : []));
}

function applyRecord<T>(was: Record<string, T>, p: RecordPatch<T> | undefined): Record<string, T> {
  if (!p) return was;
  const next = { ...was, ...(p.set ?? {}) };
  for (const k of p.del ?? []) delete next[k];
  return next;
}

/** The state after a patch: a new state object; every entity the patch does not name is the same object as before. */
export function applyModelPatch(s: ModelState, p: ModelPatchBody): ModelState {
  const m = s.model;
  const model: HerdrModel =
    p.machines || p.workspaces || p.tabs || p.panes || p.layouts
      ? { machines: applyList(m.machines, p.machines), workspaces: applyList(m.workspaces, p.workspaces), tabs: applyList(m.tabs, p.tabs), panes: applyList(m.panes, p.panes), layouts: applyRecord(m.layouts, p.layouts) }
      : m;
  return { model, views: applyRecord(s.views, p.views), queue: applyRecord(s.queue, p.queue), dispatchers: p.dispatchers ?? s.dispatchers, archived: p.archived ?? s.archived };
}
