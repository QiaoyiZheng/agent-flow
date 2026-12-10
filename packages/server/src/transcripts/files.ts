import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sq } from "../remote.ts";

const RECENT_DAYS = 14;
/** How many of the last bytes read a transcript tail compares on the next read, to notice a rewritten file. */

/** File access for transcripts, on this machine or another one. */
export interface TranscriptFS {
  claudeById(id: string): Promise<string | undefined>;
  codexById(id: string): Promise<string | undefined>;
  /** Claude transcripts (last two weeks) whose recorded cwd is `cwd`, newest first, at most `limit`. */
  claudeForFolder(cwd: string, limit: number): Promise<string[]>;
  /**
   * Codex rollout files (last two weeks) whose session_meta cwd is `cwd`, newest first, at most `limit`, with when
   * each was last written (ms, that machine's clock). Subagents' and auto-review's files are left out.
   */
  codexForFolder(cwd: string, limit: number): Promise<{ path: string; mtime: number }[]>;
  /** The codex threads whose name (~/.codex/session_index.jsonl, the latest one per thread) is `name`. */
  codexIdsNamed(name: string): Promise<string[]>;
  /** When the oldest of these processes (or their children) that runs codex started, by that machine's clock. */
  codexStartOfPids(pids: number[]): Promise<number | undefined>;
  /** Gemini CLI session files (last two weeks) of the project for `cwd`, last written first, at most `limit`. */
  geminiForFolder(cwd: string, limit: number): Promise<GeminiSession[]>;
  /** The Gemini CLI session file of a session id (chats/session-<time>-<first 8 of the id>.jsonl). */
  geminiById(id: string): Promise<string | undefined>;
  /** When the youngest of these processes (or their children) that runs Gemini CLI started, by that machine's clock. */
  geminiStartOfPids(pids: number[]): Promise<number | undefined>;
  exists(path: string): Promise<boolean>;
  /**
   * Bytes from `offset` (at most `max`), and the file's current size. undefined if the file is gone. `file` names the
   * file itself (device and inode, when known): another one means the file was replaced (rewritten and renamed over).
   */
  readFrom(path: string, offset: number, max: number): Promise<{ size: number; data: Buffer; file?: string } | undefined>;
  /** Write the first `bytes` of `src` (all of it when undefined) to `dst`, replacing every `from` with `to`. */
  copyPrefix(src: string, dst: string, bytes: number | undefined, from: string, to: string): Promise<void>;
  /** Run a shell command where the files are (to list skills). */
  sh(cmd: string, timeoutMs?: number): Promise<string>;
  /** The codex rollout file named by an id: a thread's first file ("…-<id>.jsonl") or a later page ("…_<id>.jsonl"). */
  codexFilesById(id: string): Promise<string[]>;
  /** The session a running claude process is in: claude keeps <config>/sessions/<pid>.json up to date (also after /clear). */
  claudeSessionOfPid(pid: number): Promise<string | undefined>;
  /**
   * The session of a claude background job. A pane that runs `claude attach <job>` only shows it: the agent is a
   * process of claude's daemon, whose <config>/sessions/<pid>.json has that jobId.
   */
  claudeSessionOfJob(job: string): Promise<string | undefined>;
  /**
   * The rollout file a running codex process (or its children) holds open, from lsof. null: checked, none open (a
   * codex that has not been sent anything yet); undefined: could not check.
   */
  codexRolloutOfPids(pids: number[]): Promise<string | null | undefined>;
}

const validPids = (pids: number[]) => pids.filter((p) => Number.isInteger(p) && p > 1);
/**
 * A codex rollout that is not a conversation of its own: its session_meta (the first line; "source" comes in its
 * first few hundred bytes) names a subagent. That is a spawned subagent ({"subagent":{"thread_spawn":…}}) or codex's
 * auto-review ({"subagent":{"other":"guardian"}}, `--approve-for-me`): one thread, in the same folder and process as
 * the conversation, written at every approval (each review repeats the user's request and ends in
 * {"outcome":"allow"}). Never a pane's conversation.
 */
const CODEX_SUBAGENT = String.raw`"source":\{"subagent"|"thread_source":"subagent"`;
const CODEX_SUBAGENT_RE = new RegExp(CODEX_SUBAGENT);
export const codexSubagentHead = (head: string) => CODEX_SUBAGENT_RE.test(head);
/** claude's background job ids are short hex ("87146d58"): also safe in a shell command. */
const JOB_ID = /^[0-9a-f]{6,36}$/i;
/** The job's session among claude session records (JSON texts): the most recently updated one with that jobId. */
export function sessionOfJob(records: string[], job: string): string | undefined {
  let best: { id: string; at: number } | undefined;
  for (const text of records) {
    try {
      const rec = JSON.parse(text);
      if (rec?.jobId !== job || typeof rec.sessionId !== "string") continue;
      const at = Number(rec.updatedAt) || 0;
      if (!best || at > best.at) best = { id: rec.sessionId, at };
    } catch {}
  }
  return best?.id;
}
/** The job a pane's `claude attach <job>` shows. */
export function attachedJob(args: string[][]) {
  for (const a of args) if (a[1] === "attach" && JOB_ID.test(a[2] ?? "")) return a[2]!;
  return undefined;
}
/** A shell command printing the first codex rollout that these processes or their children hold open (not a subagent's). */
export const openRolloutCmd = (pids: number[]) =>
  String.raw`command -v lsof >/dev/null 2>&1 || exit 0; pids="$(for p in ${validPids(pids).join(" ")}; do echo $p; pgrep -P $p 2>/dev/null; done | paste -sd, -)"; [ -n "$pids" ] || exit 0; lsof -Fn -p "$pids" 2>/dev/null | sed -n 's/^n\(.*\/sessions\/.*rollout-.*\.jsonl\)$/\1/p' | while IFS= read -r f; do head -c 4096 "$f" 2>/dev/null | grep -qE '${CODEX_SUBAGENT}' || { echo "$f"; break; }; done; echo "#checked"`;
/** The answer of openRolloutCmd: the open rollout, null when none is open, undefined when lsof could not run. */
export const parseOpenRollout = (out: string) => {
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.includes("#checked")) return undefined;
  return lines.find((l) => l !== "#checked") ?? null;
};

/** A Gemini CLI session file: when it was last written, and when its session started (its header's startTime), in ms. */
export interface GeminiSession {
  path: string;
  mtime: number;
  start?: number;
}

/** A shell command printing "<pid> <elapsed> <command>" for these processes and their children, then "#now <epoch s>". */
export const processStartCmd = (pids: number[]) =>
  String.raw`pids="$(for p in ${validPids(pids).join(" ")}; do echo $p; pgrep -P $p 2>/dev/null; done | paste -sd, -)"; [ -n "$pids" ] && ps -o pid= -o etime= -o command= -p "$pids" 2>/dev/null; echo "#now $(date +%s)"`;

/** ps's elapsed time ("[[dd-]hh:]mm:ss") in seconds. */
const elapsed = (e: string) => {
  const m = e.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  return m ? ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]) : undefined;
};

/** When the youngest (or oldest) process running `exe` started (ms), from processStartCmd's answer. */
function parseStart(out: string, exe: RegExp, pick: "youngest" | "oldest"): number | undefined {
  const now = Number(out.match(/^#now (\d+)$/m)?.[1]);
  if (!Number.isFinite(now)) return undefined;
  let start: number | undefined;
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
    if (!m || !exe.test(m[3]!)) continue;
    const e = elapsed(m[2]!);
    if (e === undefined) continue;
    const t = (now - e) * 1000;
    if (start === undefined || (pick === "youngest" ? t > start : t < start)) start = t;
  }
  return start;
}

/**
 * The answer of processStartCmd: when the youngest Gemini CLI process started (ms), or undefined. (The gemini
 * executable or its script, node …/gemini.js, not a command that merely mentions it; it restarts itself as a child.)
 */
export const parseGeminiStart = (out: string) => parseStart(out, /(^|\/)gemini(\.js)?(\s|$)/, "youngest");
/** The same for codex: the oldest codex process, the pane's own (its tool commands are its children). */
export const parseCodexStart = (out: string) => parseStart(out, /(^|\/)codex(\.js)?(\s|$)/, "oldest");

/** The thread a codex rollout file belongs to: "rollout-<time>-<id>.jsonl" (a later page: "…_<id>.jsonl"). */
export const codexIdOf = (path: string) => path.match(/[-_]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1];
/** The threads named `name` among session_index.jsonl lines ({id, thread_name, updated_at}; a rename adds a line). */
export function idsNamed(lines: string[], name: string): string[] {
  const latest = new Map<string, string>();
  for (const l of lines) {
    try {
      const e = JSON.parse(l);
      if (typeof e?.id === "string" && typeof e.thread_name === "string") latest.set(e.id, e.thread_name);
    } catch {}
  }
  return [...latest].filter(([, n]) => n === name).map(([id]) => id);
}
/**
 * The thread name in codex's terminal title: "<name> | <folder>", a spinner in front while it works. Before codex
 * names the thread the title is the folder alone (or the start of the first message, with no " | ").
 */
export function codexTitleName(title: string | undefined) {
  const t = title?.replace(/^[⠀-⣿]\s*/, "").trim();
  const i = t ? t.lastIndexOf(" | ") : -1;
  return i > 0 ? t!.slice(0, i).trim() : undefined;
}

/**
 * A shell command printing "<mtime s>\t<startTime>\t<path>" for the Gemini CLI sessions of the project whose folder
 * is `cwd` (the folder ~/.gemini/tmp/<project>/.project_root names), last written first.
 */
export const geminiFolderCmd = (cwd: string, limit: number) =>
  String.raw`g="${"$"}{GEMINI_CLI_HOME:-$HOME}/.gemini"; want=${sq(cwd)}; for d in "$g"/tmp/*/; do [ "$(cat "$d.project_root" 2>/dev/null)" = "$want" ] || continue; find "$d"chats -maxdepth 1 -name 'session-*.jsonl' -mtime -${RECENT_DAYS} 2>/dev/null | while IFS= read -r f; do m=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null); st=$(head -c 2000 "$f" | head -n 1 | sed -n 's/.*"startTime":"\([^"]*\)".*/\1/p'); printf '%s\t%s\t%s\n' "$m" "$st" "$f"; done; done | sort -rn | head -n ${Math.max(1, Math.floor(limit))}`;

export const parseGeminiFolder = (out: string): GeminiSession[] =>
  out
    .split("\n")
    .map((l) => l.split("\t"))
    .filter((p) => p.length >= 3 && p[2]!.trim() && Number.isFinite(Number(p[0])))
    .map(([m, st, ...path]) => ({ path: path.join("\t").trim(), mtime: Number(m) * 1000, ...(Date.parse(st!) ? { start: Date.parse(st!) } : {}) }));

export interface Roots {
  claude: string;
  codex: string;
  /** Gemini CLI's folder (~/.gemini). */
  gemini?: string;
}

export const defaultRoots = (): Roots => ({
  claude: join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects"),
  codex: join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions"),
  gemini: join(process.env.GEMINI_CLI_HOME ?? homedir(), ".gemini"),
});

/** The first line of a Gemini session file: {sessionId, startTime, kind}. */
function geminiHeader(path: string): { sessionId?: string; startTime?: string; kind?: string } {
  try {
    const head = readHead(path, 4096);
    const nl = head.indexOf("\n");
    return JSON.parse(nl < 0 ? head : head.slice(0, nl));
  } catch {
    return {};
  }
}

function readHead(path: string, bytes = 16384) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export class LocalFS implements TranscriptFS {
  private cwdCache = new Map<string, { mtime: number; cwd?: string; subagent?: boolean }>();
  private geminiStarts = new Map<string, number>();
  constructor(readonly roots: Roots = defaultRoots()) {}

  async claudeSessionOfPid(pid: number) {
    if (!validPids([pid]).length) return undefined;
    try {
      const rec = JSON.parse(readFileSync(join(dirname(this.roots.claude), "sessions", `${pid}.json`), "utf8"));
      return typeof rec?.sessionId === "string" && rec.pid === pid ? rec.sessionId : undefined;
    } catch {
      return undefined;
    }
  }

  async claudeSessionOfJob(job: string) {
    if (!JOB_ID.test(job)) return undefined;
    const dir = join(dirname(this.roots.claude), "sessions");
    let names: string[];
    try {
      names = readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      return undefined;
    }
    const records = names.flatMap((f) => {
      try {
        const text = readFileSync(join(dir, f), "utf8");
        return text.includes(job) ? [text] : [];
      } catch {
        return [];
      }
    });
    return sessionOfJob(records, job);
  }

  async codexRolloutOfPids(pids: number[]) {
    if (!validPids(pids).length) return undefined;
    // lsof over an agent's whole process tree can take seconds (a wedged child makes it wait): never on the
    // server's own thread, and never for long
    const p = Bun.spawn(["sh", "-c", openRolloutCmd(pids)], { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => p.kill(), 15_000);
    const text = await new Response(p.stdout).text();
    clearTimeout(timer);
    return parseOpenRollout(text);
  }

  async geminiStartOfPids(pids: number[]) {
    if (!validPids(pids).length) return undefined;
    // asked every few seconds while a gemini pane is open: not blocking the server meanwhile
    const p = Bun.spawn(["sh", "-c", processStartCmd(pids)], { stdout: "pipe", stderr: "ignore" });
    return parseGeminiStart(await new Response(p.stdout).text());
  }

  private get geminiRoot() {
    return this.roots.gemini ?? join(process.env.GEMINI_CLI_HOME ?? homedir(), ".gemini");
  }

  /** The folder Gemini CLI keeps a project's sessions in (tmp/<project>), from projects.json or the folders' markers. */
  private geminiProject(cwd: string): string | undefined {
    const tmp = join(this.geminiRoot, "tmp");
    try {
      const slug = JSON.parse(readFileSync(join(this.geminiRoot, "projects.json"), "utf8"))?.projects?.[cwd];
      if (typeof slug === "string" && existsSync(join(tmp, slug))) return join(tmp, slug);
    } catch {}
    if (!existsSync(tmp)) return undefined;
    for (const d of readdirSync(tmp)) {
      try {
        if (readFileSync(join(tmp, d, ".project_root"), "utf8").trim() === cwd) return join(tmp, d);
      } catch {}
    }
    return undefined;
  }

  async geminiForFolder(cwd: string, limit: number) {
    const dir = this.geminiProject(cwd);
    const chats = dir && join(dir, "chats");
    if (!chats || !existsSync(chats)) return [];
    const cutoff = Date.now() - RECENT_DAYS * 86400_000;
    const hits: GeminiSession[] = [];
    for (const f of readdirSync(chats)) {
      if (!f.startsWith("session-") || !f.endsWith(".jsonl")) continue;
      const path = join(chats, f);
      let mtime: number;
      try {
        mtime = statSync(path).mtimeMs;
      } catch {
        continue;
      }
      if (mtime < cutoff) continue;
      // the start never changes: read once per file
      let start = this.geminiStarts.get(path);
      if (start === undefined) {
        start = Date.parse(geminiHeader(path).startTime ?? "");
        this.geminiStarts.set(path, start);
      }
      hits.push({ path, mtime, ...(Number.isFinite(start) ? { start } : {}) });
    }
    return hits.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
  }

  async geminiById(id: string) {
    const tmp = join(this.geminiRoot, "tmp");
    if (!/^[0-9a-z_-]+$/i.test(id) || !existsSync(tmp)) return undefined;
    const short = `-${id.slice(0, 8)}.jsonl`;
    for (const d of readdirSync(tmp)) {
      const chats = join(tmp, d, "chats");
      let files: string[];
      try {
        files = readdirSync(chats);
      } catch {
        continue;
      }
      for (const f of files) if (f.startsWith("session-") && f.endsWith(short) && geminiHeader(join(chats, f)).sessionId === id) return join(chats, f);
    }
    return undefined;
  }

  async claudeById(id: string) {
    if (!existsSync(this.roots.claude)) return undefined;
    for (const dir of readdirSync(this.roots.claude)) {
      const f = join(this.roots.claude, dir, `${id}.jsonl`);
      if (existsSync(f)) return f;
    }
    return undefined;
  }

  async codexFilesById(id: string) {
    const root = this.roots.codex;
    if (!existsSync(root) || !/^[0-9a-z-]+$/i.test(id)) return [];
    const out: string[] = [];
    const ls = (d: string) => (existsSync(d) ? readdirSync(d).sort().reverse() : []);
    for (const y of ls(root))
      for (const m of ls(join(root, y)))
        for (const d of ls(join(root, y, m)))
          for (const f of ls(join(root, y, m, d))) if (f.endsWith(`-${id}.jsonl`) || f.endsWith(`_${id}.jsonl`)) out.push(join(root, y, m, d, f));
    return out;
  }

  async codexById(id: string) {
    const root = this.roots.codex;
    if (!existsSync(root)) return undefined;
    const desc = (d: string) => (existsSync(d) ? readdirSync(d).sort().reverse() : []);
    for (const y of desc(root))
      for (const m of desc(join(root, y)))
        for (const d of desc(join(root, y, m))) {
          const hit = readdirSync(join(root, y, m, d)).find((f) => f.endsWith(`-${id}.jsonl`));
          if (hit) return join(root, y, m, d, hit);
        }
    return undefined;
  }

  async claudeForFolder(cwd: string, limit: number) {
    if (!existsSync(this.roots.claude)) return [];
    const cutoff = Date.now() - RECENT_DAYS * 86400_000;
    const hits: { path: string; mtime: number }[] = [];
    for (const dir of readdirSync(this.roots.claude)) {
      const d = join(this.roots.claude, dir);
      let files: string[];
      try {
        files = readdirSync(d).filter((f) => f.endsWith(".jsonl"));
      } catch {
        continue;
      }
      for (const f of files) {
        const path = join(d, f);
        const mtime = statSync(path).mtimeMs;
        if (mtime < cutoff) continue;
        let c = this.cwdCache.get(path);
        if (!c || c.mtime !== mtime) {
          const m = readHead(path).match(/"cwd":"((?:[^"\\]|\\.)*)"/);
          c = { mtime, cwd: m ? JSON.parse(`"${m[1]}"`) : undefined };
          this.cwdCache.set(path, c);
        }
        if (c.cwd === cwd) hits.push({ path, mtime });
      }
    }
    return hits.sort((a, b) => b.mtime - a.mtime).slice(0, limit).map((h) => h.path);
  }

  async codexForFolder(cwd: string, limit: number) {
    const root = this.roots.codex;
    if (!existsSync(root)) return [];
    const cutoff = Date.now() - RECENT_DAYS * 86400_000;
    const hits: { path: string; mtime: number }[] = [];
    const desc = (d: string) => (existsSync(d) ? readdirSync(d).sort().reverse() : []);
    for (const y of desc(root))
      for (const m of desc(join(root, y)))
        for (const d of desc(join(root, y, m))) {
          const dir = join(root, y, m, d);
          for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
            const path = join(dir, f);
            const mtime = statSync(path).mtimeMs;
            if (mtime < cutoff) continue;
            let c = this.cwdCache.get(path);
            if (!c || c.mtime !== mtime) {
              const head = readHead(path, 8192);
              const m2 = head.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
              c = { mtime, cwd: m2 ? JSON.parse(`"${m2[1]}"`) : undefined, subagent: codexSubagentHead(head) };
              this.cwdCache.set(path, c);
            }
            if (c.cwd === cwd && !c.subagent) hits.push({ path, mtime });
          }
        }
    return hits.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
  }

  async codexIdsNamed(name: string) {
    try {
      const index = join(dirname(this.roots.codex), "session_index.jsonl");
      return idsNamed(readFileSync(index, "utf8").split("\n"), name);
    } catch {
      return [];
    }
  }

  async codexStartOfPids(pids: number[]) {
    if (!validPids(pids).length) return undefined;
    const p = Bun.spawn(["sh", "-c", processStartCmd(pids)], { stdout: "pipe", stderr: "ignore" });
    return parseCodexStart(await new Response(p.stdout).text());
  }

  async exists(path: string) {
    return existsSync(path);
  }

  async copyPrefix(src: string, dst: string, bytes: number | undefined, from: string, to: string) {
    const all = readFileSync(src);
    const part = bytes === undefined ? all : all.subarray(0, bytes);
    writeFileSync(dst, part.toString("utf8").split(from).join(to));
  }

  async sh(cmd: string, timeoutMs = 15_000) {
    const child = Bun.spawn(["sh", "-c", cmd], { stdout: "pipe", stderr: "ignore", timeout: timeoutMs });
    return new Response(child.stdout).text();
  }

  async readFrom(path: string, offset: number, max: number) {
    let size: number;
    let file: string;
    try {
      const st = statSync(path);
      size = st.size;
      file = `${st.dev}:${st.ino}`;
    } catch {
      return undefined;
    }
    if (size <= offset) return { size, data: Buffer.alloc(0), file };
    const len = Math.min(size - offset, max);
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, offset);
      return { size, data: buf, file };
    } finally {
      closeSync(fd);
    }
  }
}

/** Transcript files on a remote machine, read with short shell commands over the SSH master connection. */
export class SshFS implements TranscriptFS {
  constructor(private exec: (cmd: string, opts?: { timeoutMs?: number }) => Promise<{ code: number; out: Buffer; err: string }>) {}

  private async line(cmd: string) {
    const r = await this.exec(cmd);
    const s = r.out.toString().trim().split("\n")[0]?.trim();
    return s || undefined;
  }

  async claudeSessionOfPid(pid: number) {
    if (!validPids([pid]).length) return undefined;
    const r = await this.exec(`cat "$HOME/.claude/sessions/${pid}.json" 2>/dev/null`);
    try {
      const rec = JSON.parse(r.out.toString());
      return typeof rec?.sessionId === "string" && rec.pid === pid ? rec.sessionId : undefined;
    } catch {
      return undefined;
    }
  }

  async claudeSessionOfJob(job: string) {
    if (!JOB_ID.test(job)) return undefined;
    // one record per line (claude writes each on one line)
    const r = await this.exec(`for f in "$HOME/.claude/sessions/"*.json; do grep -q '"jobId":"${job}"' "$f" 2>/dev/null && { cat "$f"; echo; }; done; true`);
    return sessionOfJob(r.out.toString().split("\n").filter((l) => l.trim()), job);
  }

  async codexRolloutOfPids(pids: number[]) {
    if (!validPids(pids).length) return undefined;
    const r = await this.exec(openRolloutCmd(pids));
    return parseOpenRollout(r.out.toString());
  }

  async geminiStartOfPids(pids: number[]) {
    if (!validPids(pids).length) return undefined;
    const r = await this.exec(processStartCmd(pids));
    return parseGeminiStart(r.out.toString());
  }

  async geminiForFolder(cwd: string, limit: number) {
    const r = await this.exec(geminiFolderCmd(cwd, limit));
    return parseGeminiFolder(r.out.toString());
  }

  geminiById(id: string) {
    if (!/^[0-9a-z_-]+$/i.test(id)) return Promise.resolve(undefined);
    const needle = sq(`"sessionId":${JSON.stringify(id)}`);
    return this.line(`for f in "${"$"}{GEMINI_CLI_HOME:-$HOME}"/.gemini/tmp/*/chats/session-*-${id.slice(0, 8)}.jsonl; do [ -f "$f" ] && head -c 2000 "$f" | head -n 1 | grep -qF ${needle} && echo "$f"; done 2>/dev/null | head -n 1`);
  }

  claudeById(id: string) {
    if (!/^[0-9a-f-]+$/i.test(id)) return Promise.resolve(undefined);
    return this.line(`ls -1 "$HOME"/.claude/projects/*/${id}.jsonl 2>/dev/null | head -n 1`);
  }

  async codexFilesById(id: string) {
    if (!/^[0-9a-z-]+$/i.test(id)) return [];
    const r = await this.exec(`ls -1 "$HOME"/.codex/sessions/*/*/*/*-${id}.jsonl "$HOME"/.codex/sessions/*/*/*/*_${id}.jsonl 2>/dev/null`);
    return r.out
      .toString()
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }

  codexById(id: string) {
    if (!/^[0-9a-z-]+$/i.test(id)) return Promise.resolve(undefined);
    return this.line(`ls -1 "$HOME"/.codex/sessions/*/*/*/*-${id}.jsonl 2>/dev/null | head -n 1`);
  }

  async claudeForFolder(cwd: string, limit: number) {
    const needle = sq(`"cwd":${JSON.stringify(cwd)}`);
    const r = await this.exec(
      `find "$HOME/.claude/projects" -name '*.jsonl' -mtime -${RECENT_DAYS} 2>/dev/null | xargs ls -t 2>/dev/null | head -n 120 | while IFS= read -r f; do head -c 20000 "$f" | grep -qF ${needle} && echo "$f"; done | head -n ${Math.max(1, Math.floor(limit))}`,
    );
    return r.out.toString().split("\n").map((l) => l.trim()).filter(Boolean);
  }

  async codexForFolder(cwd: string, limit: number) {
    const needle = sq(`"cwd":${JSON.stringify(cwd)}`);
    const r = await this.exec(
      `find "$HOME/.codex/sessions" -name 'rollout-*.jsonl' -mtime -${RECENT_DAYS} 2>/dev/null | xargs ls -t 2>/dev/null | head -n 120 | while IFS= read -r f; do h="$(head -c 8192 "$f")"; printf '%s' "$h" | grep -qF ${needle} && ! printf '%s' "$h" | grep -qE '${CODEX_SUBAGENT}' && printf '%s\t%s\n' "$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null)" "$f"; done | head -n ${Math.max(1, Math.floor(limit))}`,
    );
    return r.out
      .toString()
      .split("\n")
      .map((l) => l.trim().match(/^(\d+)\t(.+)$/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => ({ path: m[2]!, mtime: Number(m[1]) * 1000 }));
  }

  async codexIdsNamed(name: string) {
    // the lines naming it, then every line of those threads (a later rename wins)
    const needle = sq(`"thread_name":${JSON.stringify(name)}`);
    const r = await this.exec(
      String.raw`f="$HOME/.codex/session_index.jsonl"; [ -f "$f" ] || exit 0; ids="$(grep -F ${needle} "$f" | sed -n 's/.*"id":"\([0-9a-fA-F-]*\)".*/\1/p' | sort -u)"; [ -n "$ids" ] && grep -F "$ids" "$f"; true`,
    );
    return idsNamed(r.out.toString().split("\n"), name);
  }

  async codexStartOfPids(pids: number[]) {
    if (!validPids(pids).length) return undefined;
    const r = await this.exec(processStartCmd(pids));
    return parseCodexStart(r.out.toString());
  }

  async exists(path: string) {
    return (await this.line(`test -f ${sq(path)} && echo yes`)) === "yes";
  }

  async copyPrefix(src: string, dst: string, bytes: number | undefined, from: string, to: string) {
    if (!/^[0-9a-z-]+$/i.test(from) || !/^[0-9a-z-]+$/i.test(to)) throw new Error("ids must be plain uuids");
    const take = bytes === undefined ? `cat ${sq(src)}` : `head -c ${Math.max(0, Math.floor(bytes))} ${sq(src)}`;
    const r = await this.exec(`${take} | sed 's/${from}/${to}/g' > ${sq(dst)}`, { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`could not copy the conversation: ${r.err}`);
  }

  async sh(cmd: string, timeoutMs?: number) {
    return (await this.exec(cmd, { timeoutMs })).out.toString();
  }

  async readFrom(path: string, offset: number, max: number) {
    const o = Math.max(0, Math.floor(offset));
    const r = await this.exec(
      `f=${sq(path)}; [ -f "$f" ] || exit 3; s=$(wc -c < "$f" | tr -d ' '); i=$(ls -di "$f" | awk '{print $1}'); echo "$s $i"; if [ ${max} -gt 0 ] && [ "$s" -gt ${o} ]; then n=$((s-${o})); [ "$n" -gt ${max} ] && n=${max}; tail -c +$((${o}+1)) "$f" | head -c "$n"; fi`,
      { timeoutMs: 60_000 },
    );
    if (r.code !== 0) return undefined;
    const nl = r.out.indexOf(10);
    if (nl < 0) return undefined;
    const [sizeText, file] = r.out.subarray(0, nl).toString().trim().split(/\s+/);
    const size = Number(sizeText);
    return Number.isFinite(size) ? { size, data: Buffer.from(r.out.subarray(nl + 1)), ...(file ? { file } : {}) } : undefined;
  }
}
