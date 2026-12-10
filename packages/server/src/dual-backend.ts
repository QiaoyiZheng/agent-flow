// Two terminal backends on one machine, shown as one: afd (new workspaces go there) and the Herdr server that was
// used before it (what runs there stays visible and usable until it is finished or moved). Nothing is re-keyed: a
// pane keeps the id its backend gave it, and the two never collide (afd's workspace ids start with "w_", Herdr's
// never have an underscore), so teams, queues and sleep records made under Herdr stay valid.
//
// The old backend is optional. Not there at start: only afd is shown, and it is looked for again now and then.
// Seen once and then not answering: its calls fail (so the model keeps its last panes) rather than say "no panes",
// which would look like every agent there had exited.

import type { AgentKind, HLayout, SplitDirection } from "@af/core";
import { HerdrError, type HerdrAgentInfo, type HerdrSnapshot, type SavedMachine, type StartResult, type TerminalBackend, type TerminalSink, type TerminalStream } from "./herdr.ts";

/** An id of afd's (workspace, tab or pane). */
export const isAfdId = (id: string) => id.startsWith("w_");

export class DualBackend implements TerminalBackend {
  private oldSeen = false;
  private oldTriedAt = 0;

  constructor(
    readonly afd: TerminalBackend,
    readonly old: TerminalBackend,
    private isNew: (id: string) => boolean = isAfdId,
  ) {}

  private of(id: string) {
    return this.isNew(id) ? this.afd : this.old;
  }

  /** The old backend's answer; undefined while it has never answered (it is asked again every 15 s). */
  private async fromOld<T>(ask: (b: TerminalBackend) => Promise<T>): Promise<T | undefined> {
    if (!this.oldSeen && Date.now() - this.oldTriedAt < 15_000) return undefined;
    try {
      const r = await ask(this.old);
      this.oldSeen = true;
      return r;
    } catch (e) {
      this.oldTriedAt = Date.now();
      if (this.oldSeen) throw e;
      return undefined;
    }
  }

  async snapshot(): Promise<HerdrSnapshot> {
    const [a, b] = await Promise.all([this.afd.snapshot(), this.fromOld((o) => o.snapshot())]);
    if (!b) return a;
    // the old backend's workspaces first, as they were numbered; afd's after them
    const last = Math.max(0, ...b.workspaces.map((w) => w.number));
    return { workspaces: [...b.workspaces, ...a.workspaces.map((w) => ({ ...w, number: last + w.number }))], tabs: [...b.tabs, ...a.tabs], panes: [...b.panes, ...a.panes], layoutSigs: { ...b.layoutSigs, ...a.layoutSigs } };
  }

  async listAgents(): Promise<HerdrAgentInfo[]> {
    const [a, b] = await Promise.all([this.afd.listAgents(), this.fromOld((o) => o.listAgents())]);
    return [...(b ?? []), ...a];
  }

  /** An agent's name: afd's when it has one of that name, else the old backend's. */
  private async byName(target: string): Promise<TerminalBackend> {
    if (/^w[\w-]*:p[\w-]+$/.test(target)) return this.of(target);
    return (await this.afd.listAgents().catch(() => [])).some((x) => x.name === target) ? this.afd : this.old;
  }

  // new things: afd
  createWorkspace(label: string, cwd: string, env?: Record<string, string>) {
    return this.afd.createWorkspace(label, cwd, env);
  }
  addMachine(target: string, label?: string, session?: string) {
    return this.afd.addMachine(target, label, session);
  }

  // by id
  createTab(workspaceId: string, cwd: string, label: string, env: Record<string, string>) {
    return this.of(workspaceId).createTab(workspaceId, cwd, label, env);
  }
  renameTab(tabId: string, label: string) {
    return this.of(tabId).renameTab(tabId, label);
  }
  closeTab(tabId: string) {
    return this.of(tabId).closeTab(tabId);
  }
  closeWorkspace(workspaceId: string, group?: boolean) {
    return this.of(workspaceId).closeWorkspace(workspaceId, group);
  }
  renameWorkspace(workspaceId: string, label: string) {
    return this.of(workspaceId).renameWorkspace(workspaceId, label);
  }
  startAgent(name: string, kind: AgentKind, paneId: string, args: string[]): Promise<StartResult> {
    return this.of(paneId).startAgent(name, kind, paneId, args);
  }
  async prompt(name: string, text: string) {
    return (await this.byName(name)).prompt(name, text);
  }
  async sendKeys(target: string, keys: string[]) {
    return (await this.byName(target)).sendKeys(target, keys);
  }
  sendText(paneId: string, text: string) {
    return this.of(paneId).sendText(paneId, text);
  }
  readPane(paneId: string, lines: number) {
    return this.of(paneId).readPane(paneId, lines);
  }
  readScreen(paneId: string, ansi?: boolean) {
    return this.of(paneId).readScreen(paneId, ansi);
  }
  paneExists(paneId: string) {
    return this.of(paneId).paneExists(paneId);
  }
  openTerminal(paneId: string, mode: "control" | "observe", cols: number, rows: number, sink: TerminalSink): TerminalStream {
    return this.of(paneId).openTerminal(paneId, mode, cols, rows, sink);
  }
  reportAgentState(paneId: string, kind: string, state: "working" | "done" | "blocked") {
    this.of(paneId).reportAgentState?.(paneId, kind, state);
  }
  exportLayout(tabId: string): Promise<HLayout> {
    return this.of(tabId).exportLayout(tabId);
  }
  splitPane(paneId: string, direction: SplitDirection, cwd: string | undefined, env: Record<string, string>, ratio?: number) {
    return this.of(paneId).splitPane(paneId, direction, cwd, env, ratio);
  }
  closePane(paneId: string) {
    return this.of(paneId).closePane(paneId);
  }
  setSplitRatio(tabId: string, path: boolean[], ratio: number) {
    return this.of(tabId).setSplitRatio(tabId, path, ratio);
  }
  runInPane(paneId: string, command: string) {
    return this.of(paneId).runInPane(paneId, command);
  }
  renamePane(paneId: string, label: string) {
    return this.of(paneId).renamePane(paneId, label);
  }
  processArgv(paneId: string) {
    return this.of(paneId).processArgv(paneId);
  }
  processes(paneId: string) {
    return this.of(paneId).processes(paneId);
  }
  shellPid(paneId: string) {
    return this.of(paneId).shellPid(paneId);
  }

  // SSH machines: those the old backend has saved keep it there; those added since get afd
  async savedMachines(): Promise<SavedMachine[]> {
    const [a, b] = await Promise.all([this.afd.savedMachines(), this.old.savedMachines().catch(() => [] as SavedMachine[])]);
    return [...b.map((m) => ({ ...m, backend: "herdr" as const })), ...a.map((m) => ({ ...m, backend: "afd" as const }))];
  }
  async removeMachine(profileId: string) {
    if ((await this.afd.savedMachines()).some((m) => m.id === profileId)) return this.afd.removeMachine(profileId);
    if (!this.oldSeen) throw new HerdrError("unavailable", "that machine is in Herdr's list, and Herdr does not answer");
    return this.old.removeMachine(profileId);
  }

  watchLifecycle(onEvent: () => void) {
    const a = this.afd.watchLifecycle(onEvent);
    const b = this.old.watchLifecycle(onEvent);
    return () => (a(), b());
  }
}
