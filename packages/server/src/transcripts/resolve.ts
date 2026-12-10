import type { ChatSource, HPane } from "@af/core";
import { adapterFor, adapters } from "../agents-kit/index.ts";
import { type Agent, isAgent, parserOf } from "./parse.ts";
import { type TranscriptFS, type GeminiSession, attachedJob, codexIdOf, codexSubagentHead, codexTitleName } from "./files.ts";

export interface ResolveInput {
  pane: HPane;
  /** All panes, to tell when several claude agents share one folder. */
  panes: HPane[];
  /** Session known to agent-flow for this pane: given at launch, or reported by the agent's SessionStart hook. */
  knownSession?: string;
  knownPath?: string;
  /** The pane's recent screen text, to tell apart several claude agents in one folder. */
  screen?: () => Promise<string>;
  /** argv of the pane's foreground processes, fetched lazily. */
  argv: () => Promise<string[][]>;
  /** pids of the pane's foreground processes, fetched lazily: the exact way to a running claude's or codex's file. */
  pids?: () => Promise<number[]>;
  inactive?: boolean;
}


/** Text compared between a screen and a transcript: no whitespace, markdown marks, or bullets. */
export const norm = (t: string) => t.replace(/[\s*_`#>|$\\~•●⏺❯›⎿✦]+/g, "").toLowerCase();

/** Lines the agent drew for prompts and replies ("❯ …", "● …"), normalized, as matching keys. */
export function screenSnippets(screen: string) {
  const out = new Set<string>();
  for (const line of screen.split("\n")) {
    const m = line.match(/^\s*(?:❯|›|>|●|⏺|•|✦)\s*(.+)$/);
    if (!m) continue;
    const n = norm(m[1]!);
    if (n.length >= 10) out.add(n.slice(0, 24));
  }
  return [...out];
}

/** Normalized user text, assistant text and tool lines of a transcript's last part. */
async function transcriptText(fs: TranscriptFS, path: string, agent: Agent) {
  const head = await fs.readFrom(path, 0, 0);
  if (!head) return "";
  const from = Math.max(0, head.size - 2 * 1024 * 1024);
  const r = await fs.readFrom(path, from, 2 * 1024 * 1024);
  if (!r) return "";
  const ctx = { n: 0 };
  const parts: string[] = [];
  for (const l of r.data.toString("utf8").split("\n")) {
    try {
      for (const op of parserOf(agent)(JSON.parse(l), ctx))
        if (op.op === "add") {
          const b = op.entry.block;
          parts.push(b.kind === "tool" ? `${b.name}(${b.summary}` : "text" in b ? b.text : "");
        }
    } catch {}
  }
  return norm(parts.join("\n"));
}

/** Of several candidate transcripts, the one whose content the pane's screen shows, if that is clear. */
export async function matchByScreen(fs: TranscriptFS, candidates: string[], screen: string, agent: Agent = "claude") {
  const snippets = screenSnippets(screen);
  if (!snippets.length || !candidates.length) return undefined;
  const scored = await Promise.all(
    candidates.map(async (path) => {
      const text = await transcriptText(fs, path, agent);
      return { path, score: snippets.filter((s) => text.includes(s)).length };
    }),
  );
  scored.sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  const enough = best!.score >= Math.min(2, snippets.length);
  return enough && best!.score > (next?.score ?? 0) ? best!.path : undefined;
}

/** The title claude gave a conversation: it appends {"type":"ai-title","aiTitle":…} records all through the
 *  file, and shows the same text as the terminal title (which Herdr reports). Cached while the file does not grow. */
const titleCache = new WeakMap<TranscriptFS, Map<string, { size: number; title?: string }>>();
export async function claudeTitle(fs: TranscriptFS, path: string): Promise<string | undefined> {
  let cache = titleCache.get(fs);
  if (!cache) titleCache.set(fs, (cache = new Map()));
  const head = await fs.readFrom(path, 0, 0);
  if (!head) return undefined;
  const hit = cache.get(path);
  if (hit && hit.size === head.size) return hit.title;
  let title: string | undefined;
  for (const span of [256 * 1024, 4 * 1024 * 1024]) {
    const r = await fs.readFrom(path, Math.max(0, head.size - span), span);
    const all = r ? [...r.data.toString("utf8").matchAll(/"type":"ai-title","aiTitle":("(?:[^"\\]|\\.)*")/g)] : [];
    if (all.length) {
      try {
        title = JSON.parse(all.at(-1)![1]!);
      } catch {}
      break;
    }
    if (head.size <= span) break;
  }
  cache.set(path, { size: head.size, title });
  return title;
}

/** Of several candidate transcripts, the one whose title is the pane's terminal title, if exactly one is. */
export async function matchByTitle(fs: TranscriptFS, candidates: string[], paneTitle: string | undefined) {
  const want = paneTitle?.trim();
  if (!want || !candidates.length) return undefined;
  const titles = await Promise.all(candidates.map((c) => claudeTitle(fs, c).catch(() => undefined)));
  const hits = candidates.filter((_, i) => titles[i]?.trim() === want);
  return hits.length === 1 ? hits[0] : undefined;
}

export type Located = { source: ChatSource } | { reason: string };
/** How one agent kind finds the conversation a pane shows (an adapter's `locate`). */
export type Locate = (fs: TranscriptFS, input: ResolveInput & { agent: Agent }) => Promise<Located>;

/**
 * The conversation a pane shows. Each agent kind finds its own (its adapter's `locate`); one that has none is found
 * by what the terminal backend reports for it (locateReported).
 */
export async function resolveTranscript(fs: TranscriptFS, input: ResolveInput): Promise<Located> {
  const agent = input.pane.agent;
  if (!isAgent(agent)) return { reason: input.pane.agent ? `rendering ${input.pane.agent} output is not supported yet` : "no agent in this pane" };
  return (adapterFor(agent).locate ?? locateReported)(fs, { ...input, agent });
}

const hit = (agent: Agent, path: string | undefined | null, how: ChatSource["how"]) => (path ? { source: { agent, path, how } } : undefined);
/** Locked to a conversation the agent has not written yet. */
const pendingFor = (agent: Agent, path = "") => ({ source: { agent, path, how: "session" as const, pending: true } });
/** How many agents of this kind run in the pane's folder (they are then told apart by the screen). */
const sharingFolder = (panes: HPane[], pane: HPane, agent: Agent) => panes.filter((p) => p.agent === agent && p.cwd === pane.cwd && p.machine === pane.machine).length;
/** A codex rollout (it starts with session_meta): a pane can change agent, and a path kept for it may be codex's. */
const isCodexFile = async (fs: TranscriptFS, path: string) => !!(await codexHead(fs, path));

/**
 * An agent whose session the terminal backend reports as a file (omp), and the default for a new agent kind: what
 * agent-flow was told, then what the backend reports; nothing is guessed.
 */
export const locateReported: Locate = async (fs, { agent, pane, knownSession, knownPath, inactive }) => {
  if (knownPath && (await isCodexFile(fs, knownPath))) knownPath = undefined;
  if (knownPath && (await fs.exists(knownPath))) return hit(agent, knownPath, "session")!;
  const reported = pane.session?.kind === "path" ? pane.session.value : undefined;
  if (inactive) {
    if (reported && (await fs.exists(reported))) return hit(agent, reported, "session")!;
    return { reason: `${agent} conversation could not be located` };
  }
  if (reported) return (await fs.exists(reported)) ? hit(agent, reported, "session")! : pendingFor(agent, reported);
  if (knownSession || pane.session) return pendingFor(agent, knownPath ?? "");
  return { reason: `${agent} has not reported its session to Herdr yet` };
};

export const locateClaude: Locate = async (fs, { agent, pane, panes, knownSession, knownPath, screen, argv, pids, inactive }) => {
  if (inactive) {
    if (knownPath && (await fs.exists(knownPath)) && !(await isCodexFile(fs, knownPath))) return hit(agent, knownPath, "session")!;
    const id = pane.session?.kind === "id" ? pane.session.value : knownSession;
    const path = pane.session?.kind === "path" ? pane.session.value : id ? await fs.claudeById(id) : undefined;
    if (path && (await fs.exists(path))) return hit(agent, path, "session")!;
    if (pane.title) {
      const titled = await matchByTitle(fs, await fs.claudeForFolder(pane.cwd, 15), pane.title);
      if (titled) return hit(agent, titled, "title")!;
    }
    return { reason: `${agent} conversation could not be located` };
  }
  const procs = pids ? await pids().catch(() => [] as number[]) : [];
  const args = await argv().catch(() => [] as string[][]);
  const flat = args.flat();

  // 1. what the running process says: exact, and up to date after /clear or /new
  for (const pid of procs) {
    const id = await fs.claudeSessionOfPid(pid).catch(() => undefined);
    if (!id) continue;
    const r = hit(agent, await fs.claudeById(id), "session");
    if (r) return r;
    // a fresh session (its file comes with the first message) — unless it resumes one, which has its own file
    if (!flat.some((a) => /^(--resume|-r|--continue|-c)(=|$)/.test(a))) return pendingFor(agent);
  }
  // `claude attach <job>`: the conversation is a background job's (it went on in a new file of its own)
  const job = attachedJob(args);
  const jobId = job ? await fs.claudeSessionOfJob(job).catch(() => undefined) : undefined;
  if (jobId) return hit(agent, await fs.claudeById(jobId), "session") ?? pendingFor(agent);

  // 2. what agent-flow or the backend was told
  if (knownPath && (await isCodexFile(fs, knownPath))) knownPath = undefined;
  if (knownPath && (await fs.exists(knownPath))) return hit(agent, knownPath, "session")!;
  if (knownSession) {
    const r = hit(agent, await fs.claudeById(knownSession), "session");
    if (r) return r;
  }
  if (pane.session?.kind === "path") return (await fs.exists(pane.session.value)) ? hit(agent, pane.session.value, "session")! : pendingFor(agent, pane.session.value);
  if (pane.session?.kind === "id") {
    const r = hit(agent, await fs.claudeById(pane.session.value), "session");
    if (r) return r;
  }
  if (knownSession || pane.session) return pendingFor(agent, knownPath ?? "");

  // 3. guesses, when the process could not be asked
  for (const a of args) {
    const i = a.findIndex((x) => x === "--resume" || x === "-r" || x === "--session-id");
    const id = i >= 0 ? a[i + 1] : a.find((x) => /^--(resume|session-id)=/.test(x))?.split("=")[1];
    if (id && /^[0-9a-f-]{36}$/i.test(id)) {
      const r = hit(agent, await fs.claudeById(id), "session");
      if (r) return r;
    }
  }
  const candidates = await fs.claudeForFolder(pane.cwd, 15);
  // the terminal title is the conversation's title: the surest sign when nothing above reported the session
  const titled = await matchByTitle(fs, candidates, pane.title);
  if (titled) return hit(agent, titled, "title")!;
  const sharing = sharingFolder(panes, pane, agent);
  if (sharing > 1) {
    const found = screen ? await matchByScreen(fs, candidates, await screen().catch(() => "")) : undefined;
    if (found) return hit(agent, found, "screen")!;
    return { reason: `${sharing} claude agents run in ${pane.cwd} and the screen does not show which conversation is this one yet` };
  }
  return hit(agent, candidates[0], "folder") ?? { reason: "no claude transcript for this folder yet" };
};

export const locateCodex: Locate = async (fs, { agent, pane, panes, knownSession, knownPath, screen, argv, pids, inactive }) => {
  if (inactive) {
    if (knownPath && (await fs.exists(knownPath))) {
      const header = await codexHead(fs, knownPath);
      if (header && !header.subagent) return hit(agent, knownPath, "session")!;
    }
    const recent = await fs.codexForFolder(pane.cwd, 15).catch(() => []);
    const titled = await codexByTitle(fs, recent, pane.title);
    if (titled) return hit(agent, titled, "title")!;
    const found = screen && (await matchByScreen(fs, recent.map((item) => item.path), await screen().catch(() => ""), agent));
    if (found) return hit(agent, found, "screen")!;
    const id = knownSession ?? (pane.session?.kind === "id" ? pane.session.value : undefined);
    const path = id ? await fs.codexById(id) : undefined;
    const header = path ? await codexHead(fs, path) : undefined;
    if (header && !header.subagent && header.cwd && sameFolder(header.cwd, pane.cwd)) return hit(agent, path, "session")!;
    return { reason: `${agent} conversation could not be located` };
  }
  const procs = pids ? await pids().catch(() => [] as number[]) : [];
  const flat = (await argv().catch(() => [] as string[][])).flat();

  // 1. what the running process says. codex (0.172) holds its rollout open only some of the time (not between
  // turns, often not during one either), so "none open" does not mean a fresh codex: step 3 tells the two apart
  let open: string | null | undefined;
  if (procs.length) {
    open = await fs.codexRolloutOfPids(procs).catch(() => undefined);
    if (open) return hit(agent, open, "session")!;
    // codex resume/fork <id> shows that conversation before writing anything of its own
    const i = flat.findIndex((a) => a === "resume" || a === "fork");
    const id = i >= 0 ? flat.slice(i + 1).find((a) => /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(a)) : undefined;
    const r = id ? hit(agent, await fs.codexById(id), "session") : undefined;
    if (r) return r;
  }

  // 2. what agent-flow or the backend was told: never a subagent's thread (auto-review's: see CODEX_SUBAGENT).
  // The backend's report only after the title, and only for a thread in the pane's folder: codex 0.172 runs the
  // conversations of all its TUIs in one background service, whose hook reports every one of them (auto-review's
  // too) as the pane that started that service
  const mine = async (path: string | undefined, reported = false) => {
    if (!path) return false;
    const h = await codexHead(fs, path);
    return !!h && !h.subagent && (!reported || !h.cwd || sameFolder(h.cwd, pane.cwd));
  };
  // a pane can change agent (claude → codex, and back): a path recorded for the other agent parses to nothing here
  if (knownPath && !(await isCodexFile(fs, knownPath))) knownPath = undefined;
  if (knownPath && (await fs.exists(knownPath)) && (await mine(knownPath))) return hit(agent, knownPath, "session")!;
  if (knownSession) {
    const path = await fs.codexById(knownSession);
    if (await mine(path)) return hit(agent, path, "session")!;
  }
  const recent = await fs.codexForFolder(pane.cwd, 15).catch(() => []);
  const titled = await codexByTitle(fs, recent, pane.title);
  if (titled) return hit(agent, titled, "title")!;
  if (pane.session?.kind === "id") {
    const path = await fs.codexById(pane.session.value);
    if (await mine(path, true)) return hit(agent, path, "session")!;
  }
  if (knownSession) return pendingFor(agent, knownPath ?? "");

  // 3. a running codex: only what it wrote since it started can be its conversation. A fresh one has written nothing
  // yet: locked to its own, never shown an older one
  const start = procs.length ? await fs.codexStartOfPids(procs).catch(() => undefined) : undefined;
  const asked = procs.length > 0 && (start !== undefined || open === null);
  const candidates = (start !== undefined ? recent.filter((r) => r.mtime >= start - START_SLACK) : asked ? [] : recent).map((r) => r.path);
  if (asked && !candidates.length) return pendingFor(agent);
  const sharing = sharingFolder(panes, pane, agent);
  if (candidates.length && sharing <= 1) return hit(agent, candidates[0]!, "folder")!;
  if (candidates.length && screen) {
    const found = await matchByScreen(fs, candidates, await screen().catch(() => ""), agent);
    if (found) return hit(agent, found, "screen")!;
  }
  if (candidates.length) return { reason: `${sharing} codex agents run in ${pane.cwd} and the screen does not show which conversation is this one yet` };
  return { reason: `${agent} has not reported its session to Herdr yet` };
};

export const locateGemini: Locate = async (fs, input) => {
  const { agent, pane, knownSession, knownPath, pids, inactive } = input;
  if (inactive) {
    if (knownPath && (await fs.exists(knownPath)) && !(await isCodexFile(fs, knownPath))) return hit(agent, knownPath, "session")!;
    const id = pane.session?.kind === "id" ? pane.session.value : knownSession;
    const path = pane.session?.kind === "path" ? pane.session.value : id ? await fs.geminiById(id) : undefined;
    if (path && (await fs.exists(path))) return hit(agent, path, "session")!;
    return { reason: `${agent} conversation could not be located` };
  }
  return resolveGemini(fs, input, pids ? await pids().catch(() => [] as number[]) : []);
};

/**
 * The terminal title is the thread's name once codex named it ("Fix and test addition | af-codex-test"), drawn by the
 * pane's own codex; also right after `codex resume` from its list, before anything is written. Among `recent` (the
 * folder's conversations, subagents left out).
 */
async function codexByTitle(fs: TranscriptFS, recent: { path: string }[], title: string | undefined) {
  const name = codexTitleName(title);
  if (!name || !recent.length) return undefined;
  const ids = new Set(await fs.codexIdsNamed(name).catch(() => [] as string[]));
  return recent.find((r) => ids.has(codexIdOf(r.path) ?? ""))?.path;
}

/**
 * A codex rollout's folder and whether it is a subagent's thread, from its session_meta; undefined if it is gone, or
 * not a rollout at all. A pane can change agent, so the file a path names may be another agent's transcript (a claude
 * one has "cwd" in its entries too, and parses to nothing as a rollout — that showed an empty conversation).
 */
export async function codexHead(fs: TranscriptFS, path: string): Promise<{ cwd?: string; subagent: boolean } | undefined> {
  const r = await fs.readFrom(path, 0, 8192).catch(() => undefined);
  if (!r) return undefined;
  // created, the session_meta comes with it (codex resume writes nothing until the first turn)
  if (r.size === 0) return { subagent: false };
  const head = r.data.toString("utf8");
  // The first record is the session_meta. Its JSON is often longer than this window (base_instructions), so the
  // record is recognized by its own fields instead of by parsing the line; a claude transcript starts with other
  // records and has none of them.
  const prefix = head.slice(0, 1024);
  if (!/"type"\s*:\s*"session_meta"/.test(prefix)) return undefined;
  const m = prefix.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  let cwd: string | undefined;
  try {
    cwd = m ? JSON.parse(`"${m[1]}"`) : undefined;
  } catch {}
  return { cwd, subagent: codexSubagentHead(head) };
}

/**
 * The agent a transcript path belongs to, from where that agent keeps its transcripts: a pane can change agent, and
 * the session kept for it then names another agent's file ("New conversation" for a codex whose pane ran claude).
 */
export const sessionAgent = (path: string | undefined): Agent | undefined => (path ? (adapters().find((a) => path.includes(`/${a.homeMarker}`))?.kind as Agent | undefined) : undefined);

/** The same folder, or one inside the other (macOS shows /tmp as /private/tmp). */
const sameFolder = (a: string, b: string) => {
  const t = (x: string) => x.replace(/\/+$/, "").replace(/^\/private\//, "/");
  return t(a) === t(b) || t(a).startsWith(`${t(b)}/`) || t(b).startsWith(`${t(a)}/`);
};

/** ps gives a process's start in whole seconds, and a session file is written a moment after its process starts. */
const START_SLACK = 3000;

/**
 * gemini: Herdr reports no session for it and it holds no file open. It writes its session file when it starts (and a
 * new one after /clear, or when it restarts itself after the folder-trust question), and appends to a session it
 * resumes, so its session is the last written of the folder's sessions that were written since its process started.
 * Several gemini agents in one folder are told apart by the session that started with the process, or the screen.
 */
async function resolveGemini(fs: TranscriptFS, { pane, panes, knownSession, knownPath, screen }: ResolveInput, procs: number[]): Promise<{ source: ChatSource } | { reason: string }> {
  const agent = "gemini" as const;
  const found = (path: string, how: ChatSource["how"]) => ({ source: { agent, path, how } });
  const start = procs.length ? await fs.geminiStartOfPids(procs).catch(() => undefined) : undefined;
  const all = await fs.geminiForFolder(pane.cwd, 20).catch(() => [] as GeminiSession[]);
  const mine = start === undefined ? [] : all.filter((c) => c.mtime >= start - START_SLACK);
  const sharing = panes.filter((p) => p.agent === "gemini" && p.cwd === pane.cwd && p.machine === pane.machine).length;

  // what agent-flow or Herdr was told: exact, unless the process started after it was last written (a restart)
  const told =
    knownPath && (await fs.exists(knownPath))
      ? knownPath
      : knownSession
        ? await fs.geminiById(knownSession).catch(() => undefined)
        : pane.session?.kind === "path" && (await fs.exists(pane.session.value))
          ? pane.session.value
          : pane.session?.kind === "id"
            ? await fs.geminiById(pane.session.value).catch(() => undefined)
            : undefined;
  if (told) {
    const c = all.find((x) => x.path === told);
    if (start === undefined || !c || c.mtime >= start - START_SLACK) {
      // alone in the folder, a session of this process written after it (/clear) is the one shown now
      const newer = sharing <= 1 && c ? mine.find((x) => x.mtime > c.mtime && x.path !== told) : undefined;
      return found(newer?.path ?? told, "session");
    }
  }

  if (start !== undefined) {
    if (!mine.length) return { source: { agent, path: "", how: "session", pending: true } }; // starting: its file comes in a moment
    if (sharing <= 1) return found(mine[0]!.path, "session");
    // the only session that started with this process (another agent's older session may have been written since)
    const own = mine.filter((c) => c.start !== undefined && c.start >= start - START_SLACK);
    if (own.length === 1) return found(own[0]!.path, "session");
    const hit = screen ? await matchByScreen(fs, mine.map((c) => c.path), await screen().catch(() => ""), agent) : undefined;
    if (hit) return found(hit, "screen");
    return { reason: `${sharing} gemini agents run in ${pane.cwd} and the screen does not show which conversation is this one yet` };
  }

  // the process could not be asked: guesses from the folder
  if (!all.length) return { reason: "no gemini session for this folder yet" };
  if (sharing <= 1) return found(all[0]!.path, "folder");
  const hit = screen ? await matchByScreen(fs, all.slice(0, 15).map((c) => c.path), await screen().catch(() => ""), agent) : undefined;
  if (hit) return found(hit, "screen");
  return { reason: `${sharing} gemini agents run in ${pane.cwd} and the screen does not show which conversation is this one yet` };
}
