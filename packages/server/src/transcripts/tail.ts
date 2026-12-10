import type { ChatOp, ChatSource } from "@af/core";
import { type Agent, parserOf, type ParseCtx } from "./parse.ts";
import type { TranscriptFS } from "./files.ts";

/** Load at most this much of a transcript when opening it; older history is skipped. */
/**
 * How much of a transcript is opened at first, and how much more each time the user scrolls to the top: about this
 * much conversation. A line counts at most LINE_WEIGHT bytes, so a few huge lines (screenshots, request dumps)
 * cannot push the rest of the conversation out.
 */
export const WINDOW_WEIGHT = 1536 * 1024;
const LINE_WEIGHT = 4096;
/** Raw bytes read for one window at most (over SSH less: it is slower). */
export const WINDOW_RAW = 96 * 1024 * 1024;
export const WINDOW_RAW_REMOTE = 24 * 1024 * 1024;
/** Kept for callers that size the first window in bytes (tests). */
export const MAX_INITIAL = WINDOW_WEIGHT;
const SCAN_CHUNK = 4 * 1024 * 1024;

/**
 * The start of the window that ends at `end`: a line start such that the lines in [start, end) weigh about
 * `weight` (each line at most LINE_WEIGHT), or 0. Never more than `raw` bytes back.
 */
export async function windowStart(fs: TranscriptFS, path: string, end: number, weight: number, raw: number): Promise<number> {
  let lineStart = end; // start of the last line counted (end itself: nothing counted yet)
  let total = 0;
  let pos = end;
  while (pos > 0) {
    const from = Math.max(0, pos - SCAN_CHUNK);
    const r = await fs.readFrom(path, from, pos - from);
    if (!r) return lineStart;
    const d = r.data;
    for (let i = d.length - 1; i >= 0; i--) {
      if (d[i] !== 10) continue;
      const start = from + i + 1;
      if (start < lineStart) {
        total += Math.min(lineStart - start, LINE_WEIGHT);
        lineStart = start;
        if (total >= weight || end - lineStart >= raw) return lineStart;
      }
    }
    pos = from;
  }
  return 0;
}

/**
 * Images in chat ops travel as references ("afimg:<id>"), fetched by the browser only when shown: screenshots made
 * transcripts send megabytes on every open. A reference names the line the image is on; reading it again gives the
 * image. Small images stay inline.
 */
const INLINE_IMAGE = 24 * 1024;
interface ImageRef {
  fs: TranscriptFS;
  agent: Agent;
  path: string;
  line: number;
  k: number;
}
const imageRefs = new Map<string, ImageRef>();
let imageSeq = 0;
const MAX_REFS = 20_000;
function refImage(ref: ImageRef) {
  const id = `${(++imageSeq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  imageRefs.set(id, ref);
  if (imageRefs.size > MAX_REFS) imageRefs.delete(imageRefs.keys().next().value!);
  return `afimg:${id}`;
}

/** Every image list in an op, in order. */
function imageLists(op: ChatOp): string[][] {
  if (op.op === "add") {
    const b = op.entry.block as { images?: string[] };
    return b.images ? [b.images] : [];
  }
  if (op.op === "result") return op.images ? [op.images] : [];
  if (op.op === "update") return op.set.images ? [op.set.images] : [];
  return [];
}

/** The image an "afimg:" reference stands for: its bytes and type, read from the transcript again. */
export async function chatImage(id: string): Promise<{ type: string; bytes: Buffer } | undefined> {
  const ref = imageRefs.get(id);
  if (!ref) return undefined;
  const r = await ref.fs.readFrom(ref.path, ref.line, 64 * 1024 * 1024);
  if (!r) return undefined;
  const nl = r.data.indexOf(10);
  const line = r.data.subarray(0, nl < 0 ? r.data.length : nl).toString("utf8");
  let ops: ChatOp[];
  try {
    ops = parserOf(ref.agent)(JSON.parse(line), { n: 0 });
  } catch {
    return undefined;
  }
  const all = ops.flatMap(imageLists).flat();
  const url = all[ref.k];
  const m = url?.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!m) return undefined;
  return { type: m[1] || "image/png", bytes: m[2] ? Buffer.from(m[3]!, "base64") : Buffer.from(decodeURIComponent(m[3]!)) };
}
const TAIL_MARK = 512;

/** A transcript's first line, parsed (session headers), or undefined. */
async function firstLine(fs: TranscriptFS, path: string): Promise<any> {
  const r = await fs.readFrom(path, 0, 512 * 1024);
  if (!r) return undefined;
  const nl = r.data.indexOf(10);
  try {
    return JSON.parse(r.data.subarray(0, nl < 0 ? r.data.length : nl).toString("utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The earlier files a codex rollout continues, nearest first: after a rewind (or a fork) codex starts a new file
 * whose header names its base (history_base: the id the base file is named by, and the byte it ends at) and holds
 * only what comes after it. The first rewind names the thread's first file, a later one the page before it.
 */
export async function codexBases(fs: TranscriptFS, path: string, depth = 0): Promise<{ path: string; end: number }[]> {
  if (depth > 30) return [];
  const head = await firstLine(fs, path);
  const base = head?.type === "session_meta" ? head.payload?.history_base : undefined;
  const id = typeof base?.thread_id === "string" ? base.thread_id : undefined;
  const end = Number(base?.end_byte_offset);
  if (!id || !Number.isFinite(end) || end <= 0) return [];
  const file = (await fs.codexFilesById(id).catch(() => [] as string[])).find((f) => f !== path);
  if (!file) return [];
  return [{ path: file, end }, ...(await codexBases(fs, file, depth + 1))];
}

/**
 * Follows one transcript file: parses its last part (about WINDOW_WEIGHT of conversation), then whatever gets
 * appended, and earlier parts on request (the user scrolled to the top).
 */
export class TranscriptTail {
  private offset = -1;
  private partial = Buffer.alloc(0);
  private ctx: ParseCtx = { n: 0 };
  /** The last bytes read (up to TAIL_MARK): read again each time to notice a rewrite. */
  private mark = Buffer.alloc(0);
  /** The file read (device and inode), when the file access tells it. */
  private file?: string;
  /** Where the part shown so far starts (a line start): earlier parts are read from before it. 0: all of it. */
  skipped = 0;
  private pages = 0;
  /** Earlier files this one continues (codex after a rewind), nearest first, and how far back each is read. */
  private bases: { path: string; end: number }[] = [];
  private baseAt = -1;
  private baseSkipped = 0;
  /** Files (this one, its bases) that start where a rewind went back to. */
  private rewound = new Set<string>();

  constructor(
    readonly source: ChatSource,
    private fs: TranscriptFS,
    /** About how much conversation a window holds (see WINDOW_WEIGHT). */
    private weight = WINDOW_WEIGHT,
    private raw = WINDOW_RAW,
    /** Byte ranges of this file whose entries are hidden (turns removed by a rewind the file does not show yet). */
    private cuts: () => { from: number; to: number }[] = () => [],
  ) {}

  /** Earlier conversation exists before what was read. */
  get more() {
    if (this.baseAt < 0) return this.skipped > 0 || this.bases.length > 0;
    return this.baseSkipped > 0 || this.baseAt < this.bases.length - 1;
  }

  /**
   * Parse [from, to) of a file (whole lines), with `ctx`. Entries of the transcript itself remember where their line
   * starts (fork and rewind points); entries of a base file do not. Entries in a cut range are left out.
   */
  private async parseRange(from: number, to: number, ctx: ParseCtx, data?: Buffer, path = this.source.path): Promise<ChatOp[]> {
    const buf = data ?? (await this.fs.readFrom(path, from, to - from))?.data;
    if (!buf) return [];
    const own = path === this.source.path;
    const cuts = own ? this.cuts() : [];
    const parse = parserOf(this.source.agent);
    const ops: ChatOp[] = [];
    for (let pos = 0; pos < buf.length; ) {
      let nl = buf.indexOf(10, pos);
      if (nl < 0) nl = buf.length;
      const lineStart = from + pos;
      const raw = buf.subarray(pos, nl);
      pos = nl + 1;
      if (raw.length < 2) continue;
      let lineOps: ChatOp[];
      try {
        lineOps = parse(JSON.parse(raw.toString("utf8")), ctx);
      } catch {
        continue;
      }
      const hidden = cuts.some((c) => lineStart >= c.from && lineStart < c.to);
      let k = 0;
      for (const op of lineOps) {
        if (op.op === "add") {
          if (hidden) continue; // still parsed: the parser's state (open tool calls, the conversation tree) stays right
          if (own) op.entry.ref = lineStart;
          const b = op.entry.block;
          if (lineStart === 0 && this.rewound.has(path) && b.kind === "notice" && b.divider && /^(Continued from an earlier file|Forked from)/.test(b.text))
            op.entry.block = { ...b, text: "↶ Rewound here: the turns that came after this point were removed" };
        }
        for (const list of imageLists(op))
          for (let i = 0; i < list.length; i++, k++)
            if (list[i]!.length > INLINE_IMAGE && list[i]!.startsWith("data:")) list[i] = refImage({ fs: this.fs, agent: this.source.agent, path, line: lineStart, k });
        ops.push(op);
      }
    }
    return ops;
  }

  /**
   * New ops since the last call. Starts over if the file was rewritten: it shrank, it is another file now (written
   * next to it and renamed over it, as omp does when it rewrites a session, e.g. to prune old tool output: often to
   * the same size or larger), or the bytes just before the read offset changed. Bytes further back may change in
   * place without a restart (omp's fixed-width title line).
   */
  async read(again = false): Promise<{ ops: ChatOp[]; reset: boolean }> {
    const reset = again;
    let first = false;
    if (this.offset < 0) {
      const head = await this.fs.readFrom(this.source.path, 0, 0);
      if (!head) return { ops: [], reset };
      this.offset = await windowStart(this.fs, this.source.path, head.size, this.weight, this.raw);
      this.skipped = this.offset;
      this.file = head.file;
      this.bases = this.source.agent === "codex" ? await codexBases(this.fs, this.source.path).catch(() => []) : [];
      this.baseAt = -1;
      // a file whose base goes on past the point it continues from: the turns after that point were rewound away
      this.rewound.clear();
      const chain = [this.source.path, ...this.bases.map((b) => b.path)];
      for (let i = 0; i < this.bases.length; i++) {
        const b = this.bases[i]!;
        if (((await this.fs.readFrom(b.path, 0, 0))?.size ?? 0) > b.end) this.rewound.add(chain[i]!);
      }
      first = true;
    }
    const back = this.mark.length;
    // the first read takes the whole window at once; later ones what was appended (16 MB at a time)
    const chunk = await this.fs.readFrom(this.source.path, this.offset - back, (first ? this.raw : 16 * 1024 * 1024) + back);
    if (!chunk) return { ops: [], reset };
    const replaced = !!this.file && !!chunk.file && chunk.file !== this.file;
    if (replaced || chunk.size < this.offset || (back && !chunk.data.subarray(0, back).equals(this.mark))) {
      this.offset = -1; // as when first opened
      this.skipped = 0;
      this.partial = Buffer.alloc(0);
      this.mark = Buffer.alloc(0);
      this.file = undefined;
      this.ctx = { n: 0 };
      this.pages = 0;
      if (again) return { ops: [], reset }; // rewritten again while starting over: the next read starts over once more
      return this.read(true);
    }
    this.file ??= chunk.file;
    const data = chunk.data.subarray(back);
    if (!data.length) return { ops: [], reset };
    this.mark = Buffer.from((data.length >= TAIL_MARK ? data : Buffer.concat([this.mark, data])).subarray(-TAIL_MARK));
    // split on newline bytes, so a read that ends inside a multi-byte character cannot corrupt a line
    const buf = this.partial.length ? Buffer.concat([this.partial, data]) : data;
    // byte offset in the file where buf starts: entries remember where their line starts (fork points)
    const start = this.offset - this.partial.length;
    this.offset += data.length;
    const end = buf.lastIndexOf(10);
    this.partial = Buffer.from(buf.subarray(end + 1));
    const ops = end < 0 ? [] : await this.parseRange(start, start + end + 1, this.ctx, buf.subarray(0, end + 1));
    // a codex file that continues earlier ones (after rewinds) and is read whole: earlier parts go first, until the
    // first window is about full
    if (first && this.skipped === 0 && this.bases.length) {
      let before: ChatOp[] = [];
      let read = start + end + 1 - this.skipped;
      for (let i = 0; i < 40 && this.more && read < this.weight; i++) {
        const earlier = await this.readEarlier();
        before = [...earlier.ops, ...before];
        read += earlier.bytes;
      }
      return { ops: [...before, ...ops], reset };
    }
    return { ops, reset };
  }

  /**
   * The conversation before what was read so far, about one window of it. Parsed on its own (fresh state), with
   * keys of its own, so it can be put in front of what the browser has.
   */
  async readEarlier(): Promise<{ ops: ChatOp[]; more: boolean; bytes: number }> {
    let path = this.source.path;
    let end: number;
    if (this.baseAt < 0 && this.skipped > 0) end = this.skipped;
    else {
      // this file is read to its start: go on in the file it continues
      if (this.baseAt < 0 || this.baseSkipped <= 0) {
        if (this.baseAt + 1 >= this.bases.length) return { ops: [], more: false, bytes: 0 };
        this.baseAt++;
        this.baseSkipped = this.bases[this.baseAt]!.end;
      }
      path = this.bases[this.baseAt]!.path;
      end = this.baseSkipped;
    }
    const from = await windowStart(this.fs, path, end, this.weight, this.raw);
    const page = ++this.pages;
    const ctx: ParseCtx = { n: 0 };
    const ops = await this.parseRange(from, end, ctx, undefined, path);
    const key = (k: string) => `p${page}${k}`;
    for (const op of ops) {
      if (op.op === "add") op.entry.key = key(op.entry.key);
      else if (op.op === "remove") op.keys = op.keys.map(key);
    }
    if (path === this.source.path) this.skipped = from;
    else this.baseSkipped = from;
    return { ops, more: this.more, bytes: end - from };
  }
}
