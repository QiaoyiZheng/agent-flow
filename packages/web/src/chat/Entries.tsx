// An agent pane, rendered: finished output from the agent's own transcript as markdown + LaTeX, tool calls
// folded into step groups, and our own composer (paste or drop images and files). The live terminal
// appears only when it is needed: the agent waits for an answer, a slash command opened a menu, or the
// user asks for it.

import { memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ChatBlock, ChatEntry, ChatMeta, ChatOp, ChatSource, Delivery, QueuedMessage } from "@af/core";
import { TOKEN, api, failed, fileUrl, notify, onChat, onReconnect, openIn, send, useSel } from "../store";
import { Terminal } from "../Terminal";
import { drawMermaid, onHighlighterReady, renderMarkdown } from "../markdown";
import { copyCodeClick, copyText } from "../copy";
import { basename } from "../view";
import { OpenButtons } from "../Viewers";
import { type Outgoing, type Tool, outbox, sendOutgoing } from "./state";


// ---------------------------------------------------------------------------------------------

export const ATTACH_HEAD = /^Read these attached files first:\n((?:- .+\n?)+)\n?/;

export const Entry = memo(
  function Entry({ block, hl, onFork, rewind }: { block: ChatBlock; hl: number; onFork?: () => void; rewind?: RewindProp }) {
    switch (block.kind) {
      case "user":
        return <UserMessage text={block.text} images={block.images} command={block.command} onFork={onFork} rewind={rewind} />;
      case "text":
        return <Prose text={block.text} hl={hl} />;
      case "thinking":
        return <Thinking text={block.text} hl={hl} />;
      case "notice":
        return <NoticeLine n={block} hl={hl} />;
      case "tool":
        return <ToolCard t={block} />;
    }
  },
  (a, b) => a.block === b.block && a.hl === b.hl && !!a.onFork === !!b.onFork && !!a.rewind === !!b.rewind && a.rewind?.picking === b.rewind?.picking,
);

export interface RewindProp {
  agent: string;
  /** The footer's Rewind was pressed: every message offers itself. */
  picking: boolean;
  run: (code: boolean) => void;
}

export function UserMessage({ text, images, command, onFork, rewind }: { text: string; images?: string[]; command?: string; onFork?: () => void; rewind?: RewindProp }) {
  const m = text.match(ATTACH_HEAD);
  const files = m ? m[1]!.trim().split("\n").map((l) => l.replace(/^- /, "")) : [];
  const body = m ? text.slice(m[0].length) : text;
  const long = body.split("\n").length > 5 || body.length > 420;
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  return (
    <div className={`c-user ${rewind?.picking ? "pickable" : ""} ${asking ? "asking" : ""}`}>
      <span className="c-caret">›</span>
      {(onFork || rewind) && !asking && (
        <span className="c-user-actions">
          {rewind && (
            <button className={`c-rewind ${rewind.picking ? "on" : ""}`} title={`Rewind ${rewind.agent} to before this message: it and everything after it leave the conversation, and it comes back into the box below`} onClick={() => setAsking(true)}>
              ↶ rewind to here
            </button>
          )}
          {onFork && (
            <button className="c-fork" title="Fork from here: a new agent with the conversation before this message, and this message in its box to edit" onClick={onFork}>
              ⑂ fork from here
            </button>
          )}
        </span>
      )}
      {asking && rewind && (
        <div className="c-rewind-ask">
          <span>
            Rewind {rewind.agent} to before this message? It and what came after leave the conversation; the message comes back into the box below.
            {rewind.agent !== "claude" && " Files are not changed."}
          </span>
          <span className="c-rewind-btns">
            <button className="btn primary" onClick={() => (setAsking(false), rewind.run(false))}>
              Rewind{rewind.agent === "claude" ? " conversation" : ""}
            </button>
            {rewind.agent === "claude" && (
              <button className="btn" title="claude also puts back the files it edited since this message (its checkpoints)" onClick={() => (setAsking(false), rewind.run(true))}>
                Rewind conversation and code
              </button>
            )}
            <button className="btn" onClick={() => setAsking(false)}>
              Cancel
            </button>
          </span>
        </div>
      )}
      <div style={{ minWidth: 0, flex: 1 }}>
        {files.length > 0 && (
          <div className="c-files">
            {files.map((f) => (
              <AttachmentChip key={f} path={f} />
            ))}
          </div>
        )}
        {images && images.length > 0 && <Thumbs images={images} />}
        <div className={`c-user-text ${long && !open ? "clamp" : ""}`}>
          {command && <span className="c-cmd-badge">{command}</span>}
          {body}
        </div>
        {long && (
          <button className="c-more" onClick={() => setOpen((o) => !o)}>
            {open ? "show less" : "show more"}
          </button>
        )}
      </div>
    </div>
  );
}

export const short = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

/** Model, effort, mode and context use, as the agent's own status line shows them. */
export function MetaChips({ meta }: { meta: ChatMeta }) {
  const used = meta.contextTokens && meta.contextWindow ? meta.contextTokens / meta.contextWindow : undefined;
  const parts = [meta.model, meta.effort, meta.mode].filter(Boolean) as string[];
  if (!parts.length && used === undefined && meta.cost === undefined) return null;
  return (
    <span className="meta-chips">
      {parts.map((p, i) => (
        <span key={i} className="meta-chip">
          {p}
        </span>
      ))}
      {used !== undefined && (
        <span className={`meta-chip ctx ${used > 0.85 ? "hot" : used > 0.6 ? "warm" : ""}`} title={`${meta.contextTokens!.toLocaleString()} of ${meta.contextWindow!.toLocaleString()} tokens in context`}>
          <span className="ctx-bar">
            <span style={{ width: `${Math.min(100, Math.round(used * 100))}%` }} />
          </span>
          {short(meta.contextTokens!)} / {short(meta.contextWindow!)}
        </span>
      )}
      {meta.cost !== undefined && <span className="meta-chip">${meta.cost.toFixed(2)}</span>}
    </span>
  );
}

/** The model's reasoning: one dim line, opened on click. */
export function Thinking({ text, hl }: { text: string; hl: number }) {
  const [open, setOpen] = useState(false);
  const first = text.replace(/[*_#`>]/g, "").trim().split("\n")[0] ?? "";
  return (
    <div className={`c-think ${open ? "open" : ""}`}>
      <div className="c-think-head" onClick={() => setOpen((o) => !o)}>
        <span className="c-tool-caret">{open ? "▾" : "▸"}</span>
        <span className="c-think-label">Thinking</span>
        {!open && <span className="c-think-first">{first}</span>}
      </div>
      {open && (
        <div className="c-think-body">
          <Prose text={text} hl={hl} />
        </div>
      )}
    </div>
  );
}

/** A compact line (command output, wake-up, error, compaction). Its detail opens on click. */
export function NoticeLine({ n, hl }: { n: Extract<ChatBlock, { kind: "notice" }>; hl: number }) {
  const [open, setOpen] = useState(false);
  const tone = n.tone ?? "info";
  const head = (
    <>
      {n.detail && <span className="c-tool-caret">{open ? "▾" : "▸"}</span>}
      <span className="c-notice-text">{n.text}</span>
    </>
  );
  return (
    <div className={`c-notice ${tone} ${n.divider ? "divider" : ""} ${n.detail ? "has-detail" : ""}`}>
      <div className="c-notice-head" onClick={() => n.detail && setOpen((o) => !o)}>
        {head}
      </div>
      {open && n.detail && (n.divider ? <div className="c-notice-detail md-wrap"><Prose text={n.detail} hl={hl} /></div> : <pre className="c-pre c-notice-detail">{n.detail}</pre>)}
    </div>
  );
}

/** Image thumbnails; a click shows the image full size. */
export function Thumbs({ images }: { images: string[] }) {
  const [big, setBig] = useState<string>();
  const src = (i: string) => (i.startsWith("afimg:") ? `/api/chat-image?id=${encodeURIComponent(i.slice(6))}&token=${encodeURIComponent(TOKEN)}` : /^(data:|https?:|blob:)/.test(i) ? i : fileUrl(i));
  return (
    <>
      <div className="c-thumbs">
        {images.map((i, k) => (
          <img key={k} src={src(i)} alt="" loading="lazy" decoding="async" onClick={() => setBig(src(i))} />
        ))}
      </div>
      {big && (
        <div className="lightbox" onClick={() => setBig(undefined)}>
          <img src={big} alt="" />
        </div>
      )}
    </>
  );
}

export const isImage = (p: string) => /\.(png|jpe?g|gif|webp|svg)$/i.test(p);

export function AttachmentChip({ path, onRemove, preview, busy }: { path: string; onRemove?: () => void; preview?: string; busy?: boolean }) {
  const src = preview ?? (isImage(path) && path.includes("/attachments/") ? fileUrl(path) : undefined);
  return (
    <span className={`chip ${busy ? "busy" : ""}`} title={path}>
      {src ? <img src={src} alt="" /> : <span className="chip-ic">≡</span>}
      <span className="chip-name">{basename(path).replace(/^[a-z0-9]{6}-/, "")}</span>
      {onRemove && (
        <button onClick={onRemove} title="Remove">
          ✕
        </button>
      )}
    </span>
  );
}

export function OutgoingMessage({ o, pane, working, stale, onTerminal }: { o: Outgoing; pane: string; working: boolean; stale: boolean; onTerminal: () => void }) {
  const label =
    o.state === "sending"
      ? "sending…"
      : o.state === "failed"
        ? `not sent: ${o.error}`
        : working
          ? "sent now, into the current turn"
          : stale
            ? "sent, but the agent has not picked it up yet"
            : "sent";
  return (
    <div className={`c-user pending ${o.state}`}>
      <span className="c-caret">›</span>
      <div style={{ minWidth: 0, flex: 1 }}>
        {o.files.length > 0 && (
          <div className="c-files">
            {o.files.map((f) => (
              <AttachmentChip key={f} path={f} />
            ))}
          </div>
        )}
        {o.body && <div className="c-user-text">{o.body}</div>}
        <div className="c-pending">
          <span className={`live-dot ${o.state === "failed" ? "blocked" : "working"}`} />
          {label}
          {o.state === "failed" && (
            <>
              <button className="c-more" onClick={() => sendOutgoing(pane, o)}>
                retry
              </button>
              <button className="c-more" onClick={() => outbox.update(pane, (l) => l.filter((x) => x.id !== o.id))}>
                remove
              </button>
            </>
          )}
          {stale && (
            <>
              <button className="c-more" onClick={onTerminal}>
                show terminal
              </button>
              <button className="c-more" onClick={() => outbox.update(pane, (l) => l.filter((x) => x.id !== o.id))}>
                dismiss
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Refresh: the session writes a handoff document; agent-flow then closes the sessions it started that have finished,
 * closes it, and starts a fresh session here that reads the document (server handoff.ts). A second click confirms.
 */
export function RefreshButton({ pane, agent, working }: { pane: string; agent: string; working: boolean }) {
  const [armed, setArmed] = useState(false);
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  const go = () => {
    setArmed(false);
    api<{ queued: boolean }>("POST", "/pane/refresh", { pane })
      .then((r) => {
        setSent(true);
        setTimeout(() => setSent(false), 8000);
        notify("info", `${agent} will hand off${r.queued ? " when its turn ends" : ""}`, "It writes a handoff document; then agent-flow closes the sessions it started that have finished, and starts a fresh session here that reads it.");
      })
      .catch(failed("Could not refresh"));
  };
  return (
    <button
      className={armed ? "on" : ""}
      disabled={sent}
      onClick={() => (armed ? go() : setArmed(true))}
      title={`Refresh: ${agent} writes a handoff document${working ? " (after this turn)" : ""}; then agent-flow closes the sessions it started that have finished, closes ${agent}, and starts a fresh ${agent} here that reads the document and goes on. The sessions still working stay and report to it.`}
    >
      {sent ? "refreshing…" : armed ? "click again to refresh" : "↻ Refresh"}
    </button>
  );
}

/** A button that copies `text` and says "Copied" for a moment. */
export function CopyButton({ text, title = "Copy", label = "Copy" }: { text: string; title?: string; label?: string }) {
  const [state, setState] = useState<"" | "done" | "failed">("");
  return (
    <button
      type="button"
      className={`copy-btn ${state}`}
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        void copyText(text).then((ok) => {
          setState(ok ? "done" : "failed");
          setTimeout(() => setState(""), 1500);
        });
      }}
    >
      {state === "done" ? "Copied" : state === "failed" ? "Failed" : label}
    </button>
  );
}

/** A tool's command or output, with a Copy button in its corner. */
export function CopyPre({ text, out }: { text: string; out?: boolean }) {
  return (
    <div className="copy-wrap">
      <pre className={`c-pre ${out ? "out" : ""}`}>{text}</pre>
      <CopyButton text={text} />
    </div>
  );
}

export function Prose({ text, hl }: { text: string; hl: number }) {
  const html = useMemo(() => renderMarkdown(text), [text, hl]);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (root.current) void drawMermaid(root.current);
  }, [html]);
  return <div ref={root} className="c-text md" dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Documents the agent handed over in this turn: one line each, with buttons to open it (nothing opens by itself). */
export function DeliveredFiles({ docs, paneId }: { docs: Delivery[]; paneId: string }) {
  const remote = paneId.includes("~");
  return (
    <div className="c-docs">
      {docs.map((d) => (
        <div key={d.id} className="c-doc" title={d.path}>
          <span className="c-doc-ic">≡</span>
          <span className="c-doc-name">{basename(d.path)}</span>
          {(d.title || d.note) && <span className="c-doc-note">{[d.found ? "" : d.title, d.note].filter(Boolean).join(" — ")}</span>}
          <span className="c-doc-btns">
            <OpenButtons path={d.path} remote={remote} pane={paneId} delivery={d.id} />
            <button
              className="btn subtle"
              title={remote ? "Preview it in a pane next to this one (read over SSH; it updates when the file changes)" : "Preview it in a pane next to this one (it updates when the file changes)"}
              onClick={() => api("POST", "/show", { target: d.path, of: paneId, run: undefined }).catch(failed("Could not show it"))}
            >
              Preview
            </button>
          </span>
        </div>
      ))}
    </div>
  );
}

/** A folded group of tool calls: "4 steps · Bash ×3 · Edit calc.js". */
export const Steps = memo(
  function Steps({ tools }: { tools: Tool[] }) {
    const [open, setOpen] = useState(false);
    const running = tools.some((t) => !t.done && !t.aborted && !t.background);
    const bg = tools.some((t) => !t.done && !t.aborted && t.background);
    const aborted = tools.some((t) => t.aborted);
    const failed = tools.filter((t) => t.error).length;
    const counts = new Map<string, number>();
    for (const t of tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
    const edits = tools.flatMap((t) => (t.files?.length ? t.files : t.edit || t.patch ? [t.edit?.path ?? t.summary.split(" — ")[0] ?? ""] : [])).map((f) => basename(f));
    const parts = [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n));
    const label = tools.length === 1 ? `${tools[0]!.name} ${tools[0]!.summary}` : `${tools.length} steps · ${parts.join(" · ")}`;
    return (
      <div className={`c-steps ${open ? "open" : ""}`}>
        <div className="c-steps-head" onClick={() => setOpen((o) => !o)}>
          <span className="c-tool-caret">{open ? "▾" : "▸"}</span>
          <span className={`c-tool-icon ${running ? "run" : failed ? "err" : aborted ? "abort" : bg ? "bg" : "ok"}`}>{running ? "◌" : failed ? "✗" : aborted ? "⊘" : bg ? "◔" : "✓"}</span>
          <span className="c-steps-label">{label}</span>
          {edits.length > 0 && (tools.length > 1 || tools[0]!.files?.length) && (
            <span className="c-steps-edits">
              edited {[...new Set(edits)].slice(0, 3).join(", ")}
              {new Set(edits).size > 3 ? ` +${new Set(edits).size - 3}` : ""}
            </span>
          )}
        </div>
        {open && (
          <div className="c-steps-body">
            {tools.map((t) => (
              <ToolCard key={t.id} t={t} />
            ))}
          </div>
        )}
      </div>
    );
  },
  // the log replaces a tool's object whenever it changes
  (a, b) => a.tools.length === b.tools.length && a.tools.every((t, i) => t === b.tools[i]),
);

export const toolState = (t: Tool) => (t.aborted ? "abort" : !t.done ? (t.background ? "bg" : "run") : t.error ? "err" : "ok");
export const TOOL_ICON = { abort: "⊘", bg: "◔", run: "◌", err: "✗", ok: "✓" } as const;

export function ToolCard({ t }: { t: Tool }) {
  const [open, setOpen] = useState(false);
  const hasDetail = !!(t.input || t.patch || t.edit || t.output || t.report || t.images?.length);
  const st = toolState(t);
  return (
    <div className={`c-tool ${open ? "open" : ""} ${t.error ? "err" : ""}`}>
      <div className="c-tool-head" onClick={() => hasDetail && setOpen((o) => !o)}>
        <span className={`c-tool-icon ${st}`} title={st === "abort" ? "interrupted" : st === "bg" ? "running in the background" : undefined}>
          {TOOL_ICON[st]}
        </span>
        <span className="c-tool-name">{t.name}</span>
        <span className="c-tool-sum">{t.summary}</span>
        {st === "bg" && <span className="c-tool-tag">background</span>}
        {st === "abort" && <span className="c-tool-tag">interrupted</span>}
        {hasDetail && <span className="c-tool-caret">{open ? "▾" : "▸"}</span>}
      </div>
      {open && (
        <div className="c-tool-body">
          {t.input && <CopyPre text={t.input} />}
          {t.patch ? <Patch text={t.patch} /> : t.edit && <EditDiff before={t.edit.before} after={t.edit.after} />}
          {t.report && (
            <div className="c-report">
              <Prose text={t.report} hl={0} />
            </div>
          )}
          {t.images && t.images.length > 0 && <Thumbs images={t.images} />}
          {t.output && <CopyPre text={t.output} out />}
        </div>
      )}
    </div>
  );
}

export function EditDiff({ before, after }: { before: string; after: string }) {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  return (
    <div className="diff c-diff">
      {a.map((l, i) => (
        <div key={`a${i}`} className="del">
          -{l}
        </div>
      ))}
      {b.map((l, i) => (
        <div key={`b${i}`} className="add">
          +{l}
        </div>
      ))}
    </div>
  );
}

/** A unified diff: file headers, hunks, and old/new line numbers when the hunk headers give them. */
export function Patch({ text }: { text: string }) {
  type Row = { kind: "file" | "hunk" | "add" | "del" | "ctx" | "meta"; text: string; a?: number; b?: number };
  const rows = useMemo(() => {
    const out: Row[] = [];
    let a = 0;
    let b = 0;
    let numbered = false;
    for (const l of text.split("\n")) {
      const file = l.match(/^\+\+\+ (?:b\/)?(.+)$/) ?? l.match(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/);
      if (file && !(l.startsWith("+++") && out.at(-1)?.kind === "add")) {
        out.push({ kind: "file", text: file[1]!.trim() });
        continue;
      }
      if (/^--- (a\/|\/dev\/null)/.test(l) || /^(diff --git|index [0-9a-f]+\.\.|\*\*\* (Begin|End) Patch)/.test(l)) continue;
      const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
      if (h) {
        a = Number(h[1]);
        b = Number(h[2]);
        numbered = true;
        out.push({ kind: "hunk", text: h[3]?.trim() || "" });
        continue;
      }
      if (l.startsWith("@@")) {
        numbered = false;
        out.push({ kind: "hunk", text: l.slice(2).trim() });
        continue;
      }
      if (l.startsWith("+")) out.push({ kind: "add", text: l.slice(1), b: numbered ? b++ : undefined });
      else if (l.startsWith("-")) out.push({ kind: "del", text: l.slice(1), a: numbered ? a++ : undefined });
      else if (l.startsWith("\\")) out.push({ kind: "meta", text: l });
      else out.push({ kind: "ctx", text: l.startsWith(" ") ? l.slice(1) : l, a: numbered ? a++ : undefined, b: numbered ? b++ : undefined });
    }
    return out;
  }, [text]);
  const nums = rows.some((r) => r.a !== undefined || r.b !== undefined);
  return (
    <div className={`diff c-diff ${nums ? "nums" : ""}`}>
      {rows.map((r, i) =>
        r.kind === "file" ? (
          <div key={i} className="file">
            {r.text}
          </div>
        ) : r.kind === "hunk" ? (
          <div key={i} className="hunk">
            {nums ? "⋯ " : "@@ "}
            {r.text}
          </div>
        ) : (
          <div key={i} className={r.kind}>
            {nums && <span className="ln">{r.a ?? ""}</span>}
            {nums && <span className="ln">{r.b ?? ""}</span>}
            <span className="sign">{r.kind === "add" ? "+" : r.kind === "del" ? "-" : " "}</span>
            {r.text || " "}
          </div>
        ),
      )}
    </div>
  );
}

