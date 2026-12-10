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
import { type Outgoing, type PendingFile, caretRowTop, drafts, navOf, navs, nextOutId, outbox, sendOutgoing, sentLog, setNav, slashWord } from "./state";
import { AttachmentChip } from "./Entries";


// ---------------------------------------------------------------------------------------------

let fileSeq = 0;
export const nextFileId = () => ++fileSeq;

/** What each agent's own "send now" is (agent-flow presses it for Steer). */
export const STEER_KEY: Record<string, string> = { claude: "claude's Ctrl+Enter", codex: "codex's Esc on a held message", omp: "omp's Enter while it works" };

export function Composer({
  paneId,
  agent,
  focused,
  disabled,
  disabledHint,
  exited,
  onSlash,
  onMessage,
  working,
  history,
}: {
  paneId: string;
  agent: string;
  focused: boolean;
  disabled: boolean;
  disabledHint?: string;
  /** The agent exited; sending a message starts it again on its conversation. */
  exited?: boolean;
  /** One of the agent's built-in commands was sent (its terminal shows what the command shows). */
  onSlash: () => void;
  /** Anything else was sent. */
  onMessage: () => void;
  working: boolean;
  /** The user's earlier messages to this agent, oldest first (↑/↓ go through them). */
  history: () => string[];
}) {
  const draft = drafts.use(paneId);
  const { text, files } = draft;
  // ↑/↓ through earlier messages, as in a shell; what was in the box comes back after the newest (navOf)
  const setText = (t: string) => drafts.update(paneId, (d) => ({ ...d, text: t }));
  const recall = (dir: -1 | 1) => {
    const el = ta.current;
    if (!el || el.selectionStart !== el.selectionEnd) return false;
    // only from the first row (↑) or the last row (↓) as shown, wrapped lines too: elsewhere the arrows move the caret
    const row = caretRowTop(el, el.selectionStart);
    if (dir === -1 ? row > caretRowTop(el, 0) : row < caretRowTop(el, text.length)) return false;
    const was = navOf(paneId, text, history);
    const n = was ?? { list: history(), at: -1, typed: text };
    const at = n.at - dir;
    if (at >= n.list.length || (at < 0 && !was)) return false;
    setNav(paneId, at < 0 ? undefined : { ...n, at });
    const t = at < 0 ? n.typed : n.list[n.list.length - 1 - at]!;
    setText(t);
    // ↑ leaves the caret at the start, so the next ↑ goes further back; ↓ at the end
    const pos = dir === -1 ? 0 : t.length;
    requestAnimationFrame(() => ta.current?.setSelectionRange(pos, pos));
    return true;
  };
  const setFiles = (fn: (fs: PendingFile[]) => PendingFile[]) => drafts.update(paneId, (d) => ({ ...d, files: fn(d.files) }));
  const [drag, setDrag] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const cmd = useCommandMenu(paneId, text, (t) => {
    setText(t);
    requestAnimationFrame(() => {
      const el = ta.current;
      if (el) (el.focus(), el.setSelectionRange(t.length, t.length));
    });
  });
  const picker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (focused) ta.current?.focus();
  }, [focused]);
  useLayoutEffect(() => {
    const el = ta.current!;
    el.style.height = "auto";
    el.style.height = `${Math.min(220, el.scrollHeight)}px`;
  }, [text]);

  const upload = (list: FileList | File[]) => {
    for (const f of Array.from(list)) {
      const id = nextFileId();
      const preview = f.type.startsWith("image/") ? URL.createObjectURL(f) : undefined;
      setFiles((fs) => [...fs, { id, name: f.name || "pasted image", preview }]);
      fetch(`/api/upload?token=${TOKEN}&pane=${encodeURIComponent(paneId)}&name=${encodeURIComponent(f.name || "")}`, {
        method: "POST",
        headers: { "content-type": f.type || "application/octet-stream" },
        body: f,
      })
        .then(async (r) => {
          const j = await r.json();
          if (!r.ok) throw new Error(j.error?.message ?? r.statusText);
          setFiles((fs) => fs.map((x) => (x.id === id ? { ...x, path: j.path } : x)));
        })
        .catch((e) => setFiles((fs) => fs.map((x) => (x.id === id ? { ...x, error: e.message } : x))));
    }
  };

  const uploading = files.some((f) => !f.path && !f.error);
  const ready = files.filter((f) => f.path);
  const canSend = !disabled && !uploading && (text.trim().length > 0 || ready.length > 0);

  const submit = (steer = false) => {
    if (!canSend) return;
    const body = text.trim();
    const o: Outgoing = { id: nextOutId(), body, files: ready.map((f) => f.path!), prompt: body, at: Date.now(), state: "sending", steer: steer && working };
    outbox.update(paneId, (l) => [...l, o]);
    if (body) sentLog.update(paneId, (l) => [...l, { text: body, at: Date.now() }].slice(-100));
    setNav(paneId, undefined);
    drafts.update(paneId, () => ({ text: "", files: [] }));
    sendOutgoing(paneId, o);
    // the agent's own commands may show a picker or panel there; skills, unknown commands and paths need no terminal
    const word = slashWord(body);
    if (word && cmd.isBuiltin(word)) onSlash();
    else onMessage();
    ta.current?.focus();
  };

  return (
    <div
      className={`composer ${drag ? "drag" : ""} ${disabled ? "disabled" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDrag(true);
        }
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setDrag(false);
        upload(e.dataTransfer.files);
      }}
    >
      <QueuePanel paneId={paneId} agent={agent} working={working} onEdit={(q) => drafts.update(paneId, (d) => ({ text: d.text ? `${d.text}\n${q.body}` : q.body, files: [...d.files, ...q.files.map((p) => ({ id: ++fileSeq, name: basename(p), path: p }))] }))} />
      {files.length > 0 && (
        <div className="c-files composer-files">
          {files.map((f) => (
            <span key={f.id} style={{ display: "contents" }}>
              <AttachmentChip
                path={f.path ?? f.name}
                preview={f.preview}
                busy={!f.path && !f.error}
                onRemove={() => {
                  if (f.preview) URL.revokeObjectURL(f.preview);
                  setFiles((fs) => fs.filter((x) => x.id !== f.id));
                }}
              />
              {f.error && <span className="chip-err">{f.error}</span>}
            </span>
          ))}
        </div>
      )}
      {cmd.open && <CommandMenu items={cmd.items} hi={cmd.hi} loading={cmd.loading} onHover={cmd.setHi} onPick={cmd.accept} />}
      <div className="composer-row">
        <button className="composer-attach" title="Attach files" onClick={() => picker.current?.click()} disabled={disabled}>
          ＋
        </button>
        <input ref={picker} type="file" multiple hidden onChange={(e) => (e.target.files && upload(e.target.files), (e.target.value = ""))} />
        <textarea
          ref={ta}
          rows={1}
          value={text}
          disabled={disabled}
          placeholder={
            disabled
              ? (disabledHint ?? "Answer the question in the terminal above")
              : exited
                ? `${agent} exited — a message starts it again on its conversation`
                : working
                  ? agent === "codex"
                    ? `${agent} is working — Enter adds it to this turn (it is submitted after the next tool call), ⌘/Ctrl+Enter sends it now`
                    : `${agent} is working — Enter queues for after this turn, ⌘/Ctrl+Enter steers it now`
                  : `Message ${agent} — Enter to send, Shift+Enter for a new line, paste or drop images and files`
          }
          onChange={(e) => (setNav(paneId, undefined), setText(e.target.value))}
          onPaste={(e) => {
            const fl = e.clipboardData.files;
            if (fl.length) {
              e.preventDefault();
              upload(fl);
            }
          }}
          onKeyDown={(e) => {
            // earlier messages: first while going through them, else when no "/" list is open
            const arrow = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
            const plain = !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing && e.keyCode !== 229;
            if (arrow && plain && (navs.has(paneId) || !(cmd.open && cmd.items.length)) && recall(arrow)) return e.preventDefault();
            if (cmd.open && cmd.items.length) {
              if (e.key === "ArrowDown") return (e.preventDefault(), cmd.move(1));
              if (e.key === "ArrowUp") return (e.preventDefault(), cmd.move(-1));
              if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                // Enter on an exact, complete command sends it; otherwise Tab/Enter complete the highlighted one
                const pick = cmd.items[cmd.hi]!;
                if (!(e.key === "Enter" && text.trim() === pick.insert)) return (e.preventDefault(), cmd.accept(pick));
              }
              if (e.key === "Escape") return (e.preventDefault(), cmd.dismiss());
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              submit(e.metaKey || e.ctrlKey);
            }
          }}
        />
        {working && (
          <button className="composer-steer" disabled={!canSend} onClick={() => submit(true)} title={`Steer: send it to ${agent} now, into its current turn, as ${STEER_KEY[agent] ?? "its send now"} does (⌘/Ctrl+Enter)`}>
            Steer
          </button>
        )}
        <button
          className="composer-send"
          disabled={!canSend}
          onClick={() => submit()}
          title={working ? (agent === "codex" ? `Send into this turn: ${agent} submits it after the next tool call (Enter)` : `Queue: send when ${agent} finishes this turn (Enter)`) : "Send (Enter)"}
        >
          ↑
        </button>
      </div>
    </div>
  );
}

/** Messages agent-flow holds until the agent's turn ends. Each can be steered into the running turn instead. */
export function QueuePanel({ paneId, agent, working, onEdit }: { paneId: string; agent: string; working: boolean; onEdit: (q: QueuedMessage) => void }) {
  const list = useSel((s) => s.queue[paneId]) ?? [];
  const [busy, setBusy] = useState<string>();
  if (!list.length) return null;
  const act = (q: QueuedMessage, path: string, then?: (r: any) => void) => {
    setBusy(q.id);
    api("POST", path, { pane: paneId, id: q.id })
      .then((r) => then?.(r))
      .catch(failed(path.endsWith("steer") ? "Could not steer" : "That did not work"))
      .finally(() => setBusy(undefined));
  };
  return (
    <div className="queue">
      <div className="queue-head">
        <span>
          Queued · {list.length} · {working ? `sent when ${agent} finishes this turn` : `sending to ${agent}…`}
        </span>
      </div>
      {list.map((q, i) => (
        <div key={q.id} className={`queue-item ${busy === q.id ? "busy" : ""}`}>
          <span className="queue-n">{i + 1}</span>
          <div className="queue-body">
            {q.files.length > 0 && (
              <div className="c-files">
                {q.files.map((f) => (
                  <AttachmentChip key={f} path={f} />
                ))}
              </div>
            )}
            {q.body && <div className="queue-text">{q.body}</div>}
          </div>
          <div className="queue-actions">
            <button className="queue-steer" disabled={!!busy} onClick={() => act(q, "/queue/steer", (r) => r.sent && outbox.update(paneId, (l) => [...l, { id: nextOutId(), body: q.body, files: q.files, prompt: r.sent, at: Date.now(), state: "sent", steer: true }]))} title={`Send it to ${agent} now, into its current turn (${STEER_KEY[agent] ?? "its send now"})`}>
              Steer
            </button>
            <button disabled={!!busy} onClick={() => act(q, "/queue/remove", () => onEdit(q))} title="Take it out of the queue and back into the message box">
              Edit
            </button>
            <button disabled={!!busy} onClick={() => act(q, "/queue/remove")} title="Delete it">
              ✕
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// the "/" menu: built-in commands and the skills this agent loaded ("$" for codex skills)

export interface CommandItem {
  name: string;
  insert: string;
  description: string;
  kind: "command" | "skill";
}

export const commandCache = new Map<string, { at: number; items: CommandItem[] }>();

export function useCommandMenu(pane: string, text: string, setText: (t: string) => void) {
  const [all, setAll] = useState<CommandItem[]>();
  const [loading, setLoading] = useState(false);
  const [hi, setHi] = useState(0);
  const [dismissed, setDismissed] = useState<string>();
  // the menu is about the first word while it is being typed: "/", "/sk", "$img"
  const token = /^[/$][^\s]*$/.test(text) ? text : undefined;
  const wanted = !!token && dismissed !== token;
  useEffect(() => {
    if (!wanted || all) return;
    const hit = commandCache.get(pane);
    if (hit && Date.now() - hit.at < 60_000) return void setAll(hit.items);
    setLoading(true);
    api<{ items: CommandItem[] }>("GET", "/pane/commands", { pane })
      .then((r) => {
        commandCache.set(pane, { at: Date.now(), items: r.items });
        setAll(r.items);
      })
      .catch(failed("Could not load the agent's commands"))
      .finally(() => setLoading(false));
  }, [wanted, pane]);
  const items = useMemo(() => {
    if (!token || !all) return [];
    const q = token.toLowerCase();
    const pool = all.filter((c) => c.insert[0] === token[0] || (token[0] === "/" && c.insert.startsWith("/")));
    const starts = pool.filter((c) => c.insert.toLowerCase().startsWith(q));
    const word = q.slice(1);
    const inName = pool.filter((c) => !starts.includes(c) && word && c.name.toLowerCase().includes(word));
    const inDesc = pool.filter((c) => !starts.includes(c) && !inName.includes(c) && word.length > 1 && c.description.toLowerCase().includes(word));
    return [...starts, ...inName, ...inDesc].slice(0, 60);
  }, [token, all]);
  useEffect(() => setHi(0), [token]);
  return {
    open: wanted && (loading || items.length > 0),
    loading,
    items,
    hi: Math.min(hi, Math.max(0, items.length - 1)),
    setHi,
    move: (d: number) => setHi((h) => (items.length ? (h + d + items.length) % items.length : 0)),
    accept: (c: CommandItem) => {
      setDismissed(undefined);
      setText(`${c.insert} `);
    },
    dismiss: () => setDismissed(token),
    /** One of the agent's built-in commands (not a skill). Not known yet (the list did not load): taken as one. */
    isBuiltin: (word: string) => !all || all.some((c) => c.kind === "command" && c.insert.toLowerCase() === word.toLowerCase()),
  };
}

export function CommandMenu({ items, hi, loading, onHover, onPick }: { items: CommandItem[]; hi: number; loading: boolean; onHover: (i: number) => void; onPick: (c: CommandItem) => void }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector(`[data-i="${hi}"]`)?.scrollIntoView({ block: "nearest" });
  }, [hi]);
  const cur = items[hi];
  return (
    <div className="cmd-menu" onMouseDown={(e) => e.preventDefault()}>
      <div className="cmd-list" ref={list}>
        {loading && !items.length && <div className="empty" style={{ padding: 10 }}>Loading the agent's commands…</div>}
        {items.map((c, i) => (
          <div key={c.insert} data-i={i} className={`cmd-row ${i === hi ? "hi" : ""}`} onMouseEnter={() => onHover(i)} onClick={() => onPick(c)}>
            <span className="cmd-name">{c.insert}</span>
            <span className={`cmd-kind ${c.kind}`}>{c.kind}</span>
            <span className="cmd-desc">{c.description}</span>
          </div>
        ))}
      </div>
      {cur && (
        <div className="cmd-preview">
          <div className="cmd-preview-head">
            <b>{cur.insert}</b> <span className={`cmd-kind ${cur.kind}`}>{cur.kind}</span>
          </div>
          <div className="cmd-preview-text">{cur.description || "No description."}</div>
          <div className="cmd-preview-keys">Tab or Enter to insert · ↑/↓ to choose · Esc to close</div>
        </div>
      )}
    </div>
  );
}

