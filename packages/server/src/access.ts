// Where a pane's transcript is and how to read it: one place for the chat view, the "/" menu and fork.

import { adapterOf } from "./agents-kit/index.ts";
import { ARCHIVE_PREFIX, type ChatSource, type HPane } from "@af/core";
import type { Teams } from "./teams.ts";
import type { Workspaces } from "./workspaces.ts";
import { join } from "node:path";
import { LocalFS, SshFS, type TranscriptFS, resolveTranscript, sessionAgent } from "./transcripts/index.ts";
import { Cuts } from "./rewind.ts";
import { Deliveries } from "./deliveries.ts";
import { peekTranscript } from "./transcripts/peek.ts";
import { agentArgs, agentProcess, sessionOf } from "./agent-session.ts";

export type TranscriptAccess = ReturnType<typeof makeTranscriptAccess>;

/** Where a pane's conversation is, or why it cannot be told (the chat view then shows the terminal). */
export type TranscriptResolution = { source: ChatSource } | { reason: string; retain?: boolean };

export function makeTranscriptAccess(o: Teams, w: Workspaces, localFs: TranscriptFS = new LocalFS()) {
  const sshFs = new Map<string, SshFS>();
  /** Archived agents (archive.ts, set once it exists): "archive:<id>" stands for a pane wherever a conversation is read. */
  let archived: ((id: string) => { source?: ChatSource; machine: string } | undefined) | undefined;
  const setArchive = (lookup: typeof archived) => void (archived = lookup);
  const fsFor = (paneId: string): { fs: TranscriptFS; remote: boolean } => {
    // an archived agent has no pane: its machine stands in ("<machine>~x" reaches that machine's connection)
    if (paneId.startsWith(ARCHIVE_PREFIX)) {
      const machine = archived?.(paneId)?.machine ?? "local";
      paneId = machine === "local" ? "x" : `${machine}~x`;
    }
    const r = w.remoteOf(paneId);
    if (!r) return { fs: localFs, remote: false };
    const key = paneId.split("~")[0]!;
    let f = sshFs.get(key);
    if (!f) sshFs.set(key, (f = new SshFS((cmd, opts) => r.exec(cmd, opts))));
    return { fs: f, remote: true };
  };
  function known(paneId: string, agent: string | undefined) {
    const stored = w.sessions[paneId];
    if (stored && (stored.agent ?? sessionAgent(stored.path) ?? "claude") === agent) return stored;
    // an agent started with a session id of agent-flow's (a team member's is in its team's record)
    const id = adapterOf(agent)?.newSessionId ? o.sessionForPane(paneId) : undefined;
    return id ? { id, path: undefined } : undefined;
  }

  async function valid(fs: TranscriptFS, source: ChatSource) {
    if (!source.path || source.pending) return false;
    const check = adapterOf(source.agent)?.validTranscript;
    return check ? check(fs, source.path) : fs.exists(source.path);
  }

  async function lookup(pane: HPane): Promise<TranscriptResolution> {
    const { id } = pane;
    const panes = w.model.panes;
    const fs = fsFor(id).fs;
    const stopped = w.asleepRecord(id);
    const last = w.lastAgent(id);
    const agent = stopped?.agent ?? pane.agent ?? last?.agent;
    const saved = known(id, agent);
    if (stopped?.source && stopped.source.agent === agent && await valid(fs, stopped.source)) return { source: stopped.source };
    const inactive = !!stopped || !pane.agent;
    const hint = inactive ? last?.exit : undefined;
    const sourcePane = hint ? { ...pane, ...hint, agent } : { ...pane, agent, session: stopped?.herdrSession ?? pane.session };
    let processes: ReturnType<Workspaces["processes"]> | undefined;
    const processList = () => inactive ? Promise.resolve([]) : (processes ??= w.processes(id).catch(() => []));
    const r = await resolveTranscript(fs, {
      pane: sourcePane,
      panes,
      knownSession: stopped?.session?.id ?? saved?.id ?? (inactive ? last?.sessionId : undefined),
      knownPath: stopped?.session?.path ?? (inactive ? last?.path ?? saved?.path : saved?.path),
      argv: () => processList().then((ps) => ps.map((proc) => proc.argv)),
      pids: () => processList().then((ps) => ps.map((proc) => proc.pid)),
      screen: () => w.read(id, 400),
      inactive,
    });
    if ("reason" in r || r.source.pending) {
      if (inactive) return { reason: agent ? `${agent} exited; its conversation could not be located` : "no agent in this pane" };
      return "reason" in r ? { ...r, retain: last?.agent === agent && !!last?.path } : r;
    }
    if (!await valid(fs, r.source)) return { reason: "conversation file is unavailable", retain: !inactive && last?.agent === agent };
    const ref = await sessionForTranscript(fs, r.source);
    const proc = inactive ? undefined : agentProcess(r.source.agent, await processList());
    w.rememberTranscript(pane, r.source, ref?.id, proc ? agentArgs(r.source.agent, proc.argv) : undefined);
    return r;
  }

  const inFlight = new Map<string, { pane: HPane; result: Promise<TranscriptResolution> }>();
  async function resolve(paneId: string): Promise<TranscriptResolution> {
    if (paneId.startsWith(ARCHIVE_PREFIX)) {
      const rec = archived?.(paneId);
      if (!rec) return { reason: "this agent is not in the archive any more" };
      if (!rec.source || !(await valid(fsFor(paneId).fs, rec.source).catch(() => false))) return { reason: "its conversation file is not there any more" };
      return { source: rec.source };
    }
    const pane = w.model.panes.find((item) => item.id === w.canonId(paneId));
    if (!pane) return { reason: "pane is gone" };
    const current = inFlight.get(pane.id);
    if (current?.pane === pane) return current.result;
    const result = lookup(pane).then((resolution) => {
      const latest = w.model.panes.find((item) => item.id === pane.id);
      if (!latest) return { reason: "pane is gone" };
      if (latest.agent !== pane.agent || latest.asleep !== pane.asleep || latest.session?.value !== pane.session?.value) return resolve(pane.id);
      return resolution;
    }).finally(() => {
      if (inFlight.get(pane.id)?.result === result) inFlight.delete(pane.id);
    });
    inFlight.set(pane.id, { pane, result });
    return result;
  }
  /** Turns rewound away that the transcript does not show yet (see rewind.ts). */
  const cuts = new Cuts(o.opts.home ? join(o.opts.home, "cuts.json") : undefined);
  /** Documents handed over by agents (af deliver), and how they open. */
  const deliveries = new Deliveries(o.opts.home);
  /** The end of a pane's conversation: its last reply, a final error, the file's size (for watching team members). */
  const peek = async (paneId: string) => {
    const r = await resolve(paneId);
    if ("reason" in r || r.source.pending || !r.source.path) return undefined;
    return peekTranscript(fsFor(paneId).fs, r.source.agent, r.source.path);
  };
  return { fsFor, resolve, cuts, deliveries, peek, setArchive };
}

export async function sessionForTranscript(fs: TranscriptFS, source: ChatSource) {
  const head = adapterOf(source.agent)?.sessionInHead ? await fs.readFrom(source.path, 0, 64 * 1024).catch(() => undefined) : undefined;
  return sessionOf(source.agent, source, undefined, head?.data.toString("utf8"));
}
