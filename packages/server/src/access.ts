// Where a pane's transcript is and how to read it: one place for the chat view, the "/" menu and fork.

import type { ChatSource, HPane } from "@af/core";
import type { Teams } from "./teams.ts";
import type { Workspaces } from "./workspaces.ts";
import { join } from "node:path";
import { LocalFS, SshFS, type TranscriptFS, codexHead, resolveTranscript, sessionAgent } from "./transcripts/index.ts";
import { Cuts } from "./rewind.ts";
import { Deliveries } from "./deliveries.ts";
import { peekTranscript } from "./transcripts/peek.ts";

export type TranscriptAccess = ReturnType<typeof makeTranscriptAccess>;

/** Where a pane's conversation is, or why it cannot be told (the chat view then shows the terminal). */
export type TranscriptResolution = { source: ChatSource } | { reason: string };

export function makeTranscriptAccess(o: Teams, w: Workspaces) {
  const localFs = new LocalFS();
  const sshFs = new Map<string, SshFS>();
  const fsFor = (paneId: string): { fs: TranscriptFS; remote: boolean } => {
    const r = w.remoteOf(paneId);
    if (!r) return { fs: localFs, remote: false };
    const key = paneId.split("~")[0]!;
    let f = sshFs.get(key);
    if (!f) sshFs.set(key, (f = new SshFS((cmd, opts) => r.exec(cmd, opts))));
    return { fs: f, remote: true };
  };
  // the hook's report wins: it follows /clear and resumes
  const known = (p: string) => w.sessions[p] ?? (o.sessionForPane(p) ? { id: o.sessionForPane(p)! } : undefined);
  const resolve = async (paneId: string): Promise<TranscriptResolution> => {
    const panes = w.model.panes;
    const pane = panes.find((p: HPane) => p.id === paneId);
    if (!pane) return { reason: "pane is gone" } as const;
    // stopped for being idle (sleep.ts): no process to look at; its conversation was found before it was stopped.
    // A record written while a pane had changed agent can name the other agent's transcript (see codexHead): not used.
    const asleep = w.asleepRecord(paneId);
    if (asleep?.source) {
      const codexFile = !!(await codexHead(fsFor(paneId).fs, asleep.source.path));
      if (codexFile === (pane.agent === "codex")) return { source: asleep.source };
    }
    const kept = known(paneId);
    // a session kept for the pane may be another agent's (the pane changed agent): not what it shows
    const k = kept && (!kept.path || !pane.agent || sessionAgent(kept.path) === pane.agent) ? kept : undefined;
    const fs = fsFor(paneId).fs;
    // the agent exited (Herdr reports none in the pane now): its conversation as it was, still on disk, still shown —
    // a terminal alone would be empty after an agent that drew in the alternate screen (codex)
    const last = !pane.agent ? w.lastAgent(paneId) : undefined;
    if (last) {
      // only what was recorded for it then: the session kept for the pane may be another agent's (it changed agent)
      const r = await resolveTranscript(fs, {
        pane: { ...pane, agent: last.agent, session: undefined },
        panes,
        knownPath: last.path,
        argv: async () => [],
        pids: async () => [],
      });
      return "source" in r && !r.source.pending ? r : { reason: `${last.agent} exited; its conversation is gone` };
    }
    return resolveTranscript(fs, {
      pane,
      panes,
      knownSession: k?.id,
      knownPath: k?.path,
      argv: () => w.processArgv(paneId).catch(() => []),
      pids: () => w.processes(paneId).then((ps) => ps.map((x) => x.pid)),
      screen: () => w.read(paneId, 400),
    });
  };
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
  return { fsFor, known, resolve, cuts, deliveries, peek };
}
