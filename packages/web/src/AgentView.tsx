// An agent pane, rendered: finished output from the agent's own transcript as markdown + LaTeX, tool calls
// folded into step groups, and our own composer (paste or drop images and files). The live terminal
// appears only when it is needed: the agent waits for an answer, a slash command opened a menu, or the
// user asks for it.

import { memo, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ChatBlock, ChatEntry, ChatMeta, ChatOp, ChatSource, Delivery, QueuedMessage } from "@af/core";
import { TOKEN, api, failed, fileUrl, notify, onChat, onReconnect, openIn, send, useSel } from "./store";
import { Terminal } from "./Terminal";
import { drawMermaid, onHighlighterReady, renderMarkdown } from "./markdown";
import { copyCodeClick, copyText } from "./copy";
import { basename } from "./view";
import { OpenButtons } from "./Viewers";
import { Log, drafts, entryTime, messageHistory, norm, outbox, segments, sentLog } from "./chat/state";
import { MenuCard, OverlayCard, useMenu } from "./chat/Dialogs";
import { ATTACH_HEAD, CopyButton, DeliveredFiles, Entry, MetaChips, OutgoingMessage, RefreshButton, Steps } from "./chat/Entries";
import { Composer, nextFileId } from "./chat/Composer";

let seq = 0;

export function AgentView({ paneId, agent, status, background, asleep, exited, focused, onForked }: { paneId: string; agent: string; status?: string; background?: number; asleep?: string; exited?: boolean; focused: boolean; onForked?: (paneId: string) => void }) {
  const [source, setSource] = useState<ChatSource | null | undefined>(undefined);
  const [reason, setReason] = useState<string>();
  const log = useRef(new Log());
  const [version, bump] = useReducer((x: number) => x + 1, 0);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // earlier conversation: asked for when the user scrolls near the top
  const [more, setMore] = useState(false);
  const loadingEarlier = useRef(false);
  const anchor = useRef<{ height: number; top: number } | undefined>(undefined);
  const chatId = useRef("");
  const loadEarlier = () => {
    if (!more || loadingEarlier.current || !chatId.current) return;
    loadingEarlier.current = true;
    send({ type: "chat.more", id: chatId.current });
  };
  useLayoutEffect(() => {
    const el = list.current;
    const a = anchor.current;
    if (!el || !a) return;
    anchor.current = undefined;
    el.scrollTop = a.top + (el.scrollHeight - a.height);
  }, [version]);
  const [height, setHeight] = useState(0);
  const [showTerm, setShowTerm] = useState(false);
  // opened because a command was sent (not with its button): the next ordinary message closes it again
  const termByCommand = useRef(false);
  // stopped for being idle (the server's sleep.ts): its terminal is a shell now; opening it starts the agent again
  useEffect(() => {
    if (showTerm && asleep) api("POST", "/pane/wake", { pane: paneId }).catch(failed("Could not resume it"));
  }, [showTerm, asleep, paneId]);
  const [hl, setHl] = useState(0);
  useEffect(() => onHighlighterReady(() => setHl(1)), []);
  const out = outbox.use(paneId);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!out.length) return;
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, [out.length]);

  // a sent message leaves the outbox once the agent's own conversation records it
  useEffect(() => {
    const list = outbox.get(paneId);
    if (!list.some((o) => o.state === "sent")) return;
    const users = log.current.entries.filter((e) => e.block.kind === "user") as (ChatEntry & { block: { kind: "user"; text: string } })[];
    const claimed = new Set<string>();
    const done = new Set<number>();
    for (const o of list) {
      if (o.state !== "sent") continue;
      const key = norm(o.prompt).slice(0, 60);
      const hit = users.find((e) => {
        if (claimed.has(e.key)) return false;
        const t = entryTime(e.at);
        if (!Number.isNaN(t) && t < o.at - 10 * 60_000) return false;
        const n = norm(e.block.text);
        return n.includes(key) || (n.length >= 8 && key.includes(n.slice(0, 60)));
      });
      if (hit) {
        claimed.add(hit.key);
        done.add(o.id);
      }
    }
    if (done.size) outbox.update(paneId, (l) => l.filter((o) => !done.has(o.id)));
  }, [version, out]);

  useEffect(() => {
    const id = `c${++seq}`;
    log.current = new Log();
    setSource(undefined);
    const off = onChat(id, (m) => {
      if (m.type === "chat.prepend") {
        // keep what is on screen where it is: the earlier part grows the list above it
        const el = list.current;
        anchor.current = el ? { height: el.scrollHeight, top: el.scrollTop } : undefined;
        log.current.prepend(m.ops);
        setMore(m.more);
        loadingEarlier.current = false;
        return bump();
      }
      if (m.type === "chat.reset") {
        log.current = new Log();
        setSource(m.source);
        setReason(m.reason);
        setMore(!!m.more);
        loadingEarlier.current = false;
      }
      log.current.apply(m.ops);
      bump();
    });
    chatId.current = id;
    send({ type: "chat.open", id, paneId });
    // the server restarted (or the connection dropped): open it again; the server answers with the whole log
    const offR = onReconnect(() => send({ type: "chat.open", id, paneId }));
    return () => {
      off();
      offR();
      send({ type: "chat.close", id });
    };
  }, [paneId]);

  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    setHeight(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  const { menu, overlay } = useMenu(paneId, status === "blocked");
  // a dialog or notice on screen means the agent waits for the user, whatever Herdr's status says
  const blocked = status === "blocked" || !!menu || !!overlay;
  const forkable = !!source && !source.pending;
  const [forking, setForking] = useState(false);
  const fork = (before?: number, prefill?: string) => {
    setForking(true);
    api<{ paneId: string; started: boolean }>("POST", "/pane/fork", { pane: paneId, before })
      .then((r) => {
        if (prefill) drafts.update(r.paneId, () => ({ text: prefill.replace(ATTACH_HEAD, ""), files: [] }));
        if (!r.started) notify("warn", "The forked agent did not report ready yet", "Look at its pane; it may still be starting.");
        onForked?.(r.paneId);
      })
      .catch(failed("Could not fork the conversation"))
      .finally(() => setForking(false));
  };
  const forkAt = (ref: number, text: string) => () => fork(ref, text);

  // rewind to before one of your messages: agent-flow drives the agent's own picker to it (see server rewind.ts)
  const rewindable = !!source && !source.pending && (source.agent === "claude" || source.agent === "codex" || source.agent === "omp");
  const [picking, setPicking] = useState(false);
  const [rewinding, setRewinding] = useState(false);
  const firstLineOf = (t: string) => (t.split("\n").find((l) => l.trim()) ?? "").replace(/\s+/g, " ").trim();
  const rewindInfo = useMemo(() => {
    const users = log.current.entries.filter((e) => e.block.kind === "user") as (ChatEntry & { block: { kind: "user"; text: string } })[];
    const info = new Map<string, { back: number; occurrence: number }>();
    users.forEach((e, i) => {
      const fl = firstLineOf(e.block.text);
      const occurrence = users.slice(i).filter((x) => firstLineOf(x.block.text) === fl).length;
      info.set(e.key, { back: users.length - 1 - i, occurrence });
    });
    return info;
  }, [version]);
  // a message taken back comes back into the box, as in the agent's own terminal (after what is typed there already)
  const restoreDraft = (text: string) => {
    const m = text.match(ATTACH_HEAD);
    const files = m ? m[1]!.trim().split("\n").map((l) => l.replace(/^- /, "")) : [];
    const body = m ? text.slice(m[0].length) : text;
    drafts.update(paneId, (d) => ({ text: d.text.trim() ? `${d.text}\n${body}` : body, files: [...d.files, ...files.map((f) => ({ id: nextFileId(), name: basename(f), path: f }))] }));
  };
  const rewindTo = (e: ChatEntry & { block: { kind: "user"; text: string } }, code: boolean) => {
    const at = rewindInfo.get(e.key);
    if (!at) return;
    setRewinding(true);
    setPicking(false);
    api("POST", "/pane/rewind", { pane: paneId, text: e.block.text, back: at.back, occurrence: at.occurrence, ref: e.ref, code })
      .then(() => restoreDraft(e.block.text))
      .catch(failed("Could not rewind"))
      .finally(() => setRewinding(false));
  };
  useEffect(() => {
    if (!picking) return;
    const k = (ev: KeyboardEvent) => ev.key === "Escape" && (ev.preventDefault(), setPicking(false));
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, [picking]);
  const [controls, setControls] = useState(false);
  const control = (action: "interrupt" | "rewind" | "clear" | "exit") =>
    api<{ hint?: string; restored?: string }>("POST", "/pane/control", { pane: paneId, action })
      .then((r) => {
        // Esc before the agent replied: claude took the message back (the server hid it in the view)
        if (r.restored) restoreDraft(r.restored);
        // a rewind picker is the agent's own screen: show it, with what to do there
        if (action === "rewind") {
          setShowTerm(true);
          if (r.hint) notify("info", `Rewind: ${r.hint}`);
        }
      })
      .catch(failed("That did not work"));
  // Esc in this view stops the agent's turn, as in its own terminal (not while typing in a field, or in a menu)
  useEffect(() => {
    if (!focused || status !== "working") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const t = e.target as HTMLElement;
      if (t.closest(".xterm") || t.closest(".menu-card") || document.querySelector(".modal-back, .lightbox")) return;
      const typing = t.tagName === "TEXTAREA" || t.tagName === "INPUT";
      if (typing && (t as HTMLTextAreaElement).value) return; // Esc while typing keeps its meaning (close the / menu, …)
      e.preventDefault();
      control("interrupt");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focused, status, paneId]);

  // links to files in agent output (codex writes [x.ts](/Users/…/x.ts:12)) open next to this pane: in a preview on
  // the agent's machine (a remote agent's file is read over SSH; its preview has the VS Code button)
  const openLink = (e: React.MouseEvent) => {
    if (copyCodeClick(e.target)) return; // a code block's Copy button
    const a = (e.target as HTMLElement).closest("a[data-path]") as HTMLAnchorElement | null;
    if (!a) return;
    e.preventDefault();
    api("POST", "/show", { target: a.dataset.path, of: paneId }).catch((err) => {
      // a remote machine that cannot be read right now: VS Code over Remote-SSH still can
      if (paneId.includes("~")) return void openIn("vscode", a.dataset.path!, { pane: paneId });
      failed("Could not open the file")(err);
    });
  };

  // keep the newest output in view unless the user scrolled up
  useLayoutEffect(() => {
    const el = list.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [version, source, showTerm, out.length, !!menu]);
  // ... also when the view or its content changes size without a new entry: the queue panel or terminal strip
  // opening, the message box growing, an image or the code highlighter arriving
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const pin = () => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    };
    const ro = new ResizeObserver(pin);
    ro.observe(el);
    const mo = new MutationObserver(() => {
      for (const c of Array.from(el.children)) if (!observed.has(c)) (observed.add(c), ro.observe(c));
    });
    const observed = new WeakSet<Element>();
    mo.observe(el, { childList: true });
    for (const c of Array.from(el.children)) (observed.add(c), ro.observe(c));
    el.addEventListener("load", pin, true);
    return () => {
      ro.disconnect();
      mo.disconnect();
      el.removeEventListener("load", pin, true);
    };
  }, [source === null]);
  // the live terminal is only needed for prompts we cannot draw ourselves
  const termVisible = (blocked && !menu && !overlay) || showTerm;
  const stripH = Math.round(Math.min(height * 0.7, Math.max(180, height * (blocked ? 0.55 : 0.4))));
  const segs = useMemo(() => segments(log.current.entries), [version]);
  // documents this agent handed over (af deliver, or found at the end of its turn): a row of open buttons at the end
  // of the turn they came in, i.e. under the agent's reply, before the next user message. Ones from turns not loaded
  // yet (earlier pages) wait until those are.
  const deliveries = useSel((s) => s.deliveries);
  const teams = useSel((s) => s.teams);
  // Refresh (a handoff now) is for the user's own sessions; one that works for a team or on a task gets new work instead
  const isMember = teams.some((t) => !t.stopped && t.memberPanes.includes(paneId));
  // each turn's reply (its text after the turn's last tool call), copied as Markdown with the button under it;
  // a turn starts with a user message, or a message agent-flow typed in
  const replyAt = useMemo(() => {
    const at = new Map<number, string>();
    let start = 0;
    let last = -1;
    const close = () => {
      if (last < 0) return;
      const texts: string[] = [];
      for (let j = last; j >= start; j--) {
        const g = segs[j]!;
        if (g.kind === "steps") break;
        if (g.entry.block.kind === "text") texts.unshift(g.entry.block.text.trim());
      }
      if (texts.length) at.set(last, texts.join("\n\n"));
      last = -1;
    };
    segs.forEach((g, i) => {
      const b = g.kind === "entry" ? g.entry.block : undefined;
      if (b && (b.kind === "user" || (b.kind === "notice" && b.text.startsWith("[agent-flow]")))) {
        close();
        start = i + 1;
      } else if (b?.kind === "text") last = i;
    });
    close();
    return at;
  }, [segs]);
  const docsAt = useMemo(() => {
    const mine = deliveries.filter((d) => d.pane === paneId);
    const at = new Map<number, Delivery[]>();
    if (!mine.length || !segs.length) return at;
    const times = segs.map((g) => (g.kind === "entry" && g.entry.block.kind === "user" ? entryTime(g.entry.at) : NaN));
    const first = segs.map((g) => (g.kind === "entry" ? entryTime(g.entry.at) : NaN)).find((t) => !Number.isNaN(t));
    for (const d of mine) {
      const t = Date.parse(d.at);
      if (first !== undefined && t < first - 60_000) continue; // its turn is in an earlier page
      let i = times.findIndex((u) => !Number.isNaN(u) && u > t);
      if (i < 0) i = segs.length;
      const list = at.get(i) ?? [];
      // one row per file per turn: the latest hand-over of it
      at.set(i, [...list.filter((x) => x.path !== d.path), d]);
    }
    return at;
  }, [deliveries, segs, paneId]);

  if (source === null)
    return (
      <div ref={box} className="agent-view">
        <div className="agent-banner">Showing the plain terminal: {reason ?? "no transcript found"}.</div>
        {/* a startup prompt (folder trust, update, login) before there is any transcript: answer it here too */}
        {!menu && overlay && (
          <div style={{ padding: "0 16px", flex: "none" }}>
            <OverlayCard pane={paneId} overlay={overlay} onTerminal={() => {}} />
          </div>
        )}
        {blocked && menu && (
          <div style={{ padding: "0 16px", flex: "none" }}>
            <MenuCard key={menu.options.map((o) => o.label).join("|")} pane={paneId} menu={menu} focused={focused} />
          </div>
        )}
        <div style={{ flex: 1, position: "relative" }}>
          <Terminal key="full" paneId={paneId} autoFocus={focused && !(blocked && menu)} />
        </div>
      </div>
    );

  return (
    <div ref={box} className="agent-view">
      <div
        ref={list}
        className="chat"
        onClick={openLink}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          if (el.scrollTop < 400) loadEarlier();
        }}
      >
        {(picking || rewinding) && (
          <div className="rewind-banner">
            {rewinding ? `Rewinding ${agent}…` : "Pick the message to go back to: ↶ rewind to here on it. Esc to cancel."}
            {picking && (
              <button className="c-more" onClick={() => setPicking(false)}>
                cancel
              </button>
            )}
          </div>
        )}
        {source === undefined && <div className="chat-empty">Loading transcript…</div>}
        {more && (
          <button className="chat-earlier" onClick={loadEarlier}>
            {loadingEarlier.current ? "Loading earlier messages…" : "Show earlier messages"}
          </button>
        )}
        {source && !segs.length && !out.length && (
          <div className="chat-empty">{source.pending ? `New conversation. Send ${agent} a message below; it shows up here as you go.` : "Nothing yet. Send a message below."}</div>
        )}
        {segs.map((s, i) => [
          docsAt.get(i) && <DeliveredFiles key={`docs-${i}`} docs={docsAt.get(i)!} paneId={paneId} />,
          s.kind === "steps" ? (
            <Steps key={s.key} tools={s.tools} />
          ) : (
            <Entry
              key={s.entry.key}
              block={s.entry.block}
              hl={hl}
              onFork={forkable && s.entry.block.kind === "user" && s.entry.ref !== undefined ? forkAt(s.entry.ref, s.entry.block.text) : undefined}
              rewind={
                rewindable && s.entry.block.kind === "user" && !rewinding
                  ? { agent, picking, run: (code: boolean) => rewindTo(s.entry as ChatEntry & { block: { kind: "user"; text: string } }, code) }
                  : undefined
              }
            />
          ),
          replyAt.has(i) && s.kind === "entry" && (
            <div key={`reply-${s.entry.key}`} className="c-reply-actions">
              <CopyButton text={replyAt.get(i)!} title="Copy this reply as Markdown" label="Copy Markdown" />
            </div>
          ),
        ])}
        {docsAt.get(segs.length) && <DeliveredFiles docs={docsAt.get(segs.length)!} paneId={paneId} />}
        {out.map((o) => (
          <OutgoingMessage key={o.id} o={o} pane={paneId} working={status === "working"} stale={o.state === "sent" && now - o.at > 30_000 && status !== "working"} onTerminal={() => setShowTerm(true)} />
        ))}
        {menu && blocked && <MenuCard key={menu.options.map((o) => o.label).join("|")} pane={paneId} menu={menu} focused={focused} />}
        {!menu && overlay && <OverlayCard pane={paneId} overlay={overlay} onTerminal={() => setShowTerm(true)} />}
        {source?.how === "folder" && <div className="chat-note">Transcript matched by folder: {source.path}</div>}
        {source?.how === "screen" && <div className="chat-note">Transcript matched by screen content: {source.path}</div>}
        {source?.how === "title" && <div className="chat-note">Transcript matched by conversation title: {source.path}</div>}
      </div>
      {termVisible && height > 0 && (
        <div className={`live ${blocked ? "blocked" : ""}`}>
          <Terminal key="strip" paneId={paneId} autoFocus={focused && blocked} strip={{ fullHeight: height, viewHeight: stripH }} />
        </div>
      )}
      <div className={`agent-status ${status ?? ""} ${background && status !== "working" ? "background" : ""}`}>
        <span className={`live-dot ${background && status !== "working" ? "working" : (status ?? "")}`} />
        <span>
          {blocked
            ? menu
              ? "waiting for your choice"
              : overlay
                ? "the agent shows a notice above"
                : "waiting for your answer in the terminal"
            : status === "working"
              ? "working…"
              : background
                ? `waiting on ${background} background task${background === 1 ? "" : "s"} · you can still send it messages`
                : status === "done"
                  ? "done"
                  : "idle"}
        </span>
        <MetaChips meta={log.current.meta} />
        <span className="spacer" />
        {status === "working" && (
          <button className="stop" title={`Stop ${agent}'s turn (Esc). What you queued stays queued.`} onClick={() => control("interrupt")}>
            ■ Stop
          </button>
        )}
        {rewindable && (
          <button className={picking ? "on" : ""} disabled={rewinding} title="Rewind: pick one of your messages to go back to; the conversation continues from before it" onClick={() => setPicking((v) => !v)}>
            {rewinding ? "rewinding…" : "↶ Rewind"}
          </button>
        )}
        <span className="menu-wrap">
          <button title="More controls" onClick={() => setControls((c) => !c)}>
            ⋯
          </button>
          {controls && (
            <div className="menu up" onMouseLeave={() => setControls(false)} onClick={() => setControls(false)}>
              <div className="item" onClick={() => control("interrupt")}>
                ■ Stop the turn <span className="kbd">Esc</span>
              </div>
              {rewindable && (
                <div className="item" onClick={() => setPicking(true)}>
                  ↶ Rewind to one of your messages…
                </div>
              )}
              <div className="item" onClick={() => control("rewind")}>
                ↶ Open {agent}'s own rewind list <span className="kbd">{agent === "omp" ? "/rewind" : "Esc Esc"}</span>
              </div>
              <div className="item" onClick={() => control("clear")}>
                ⌫ Clear what is typed in {agent}'s own box <span className="kbd">Ctrl+C</span>
              </div>
              <div
                className="item danger"
                onClick={() => {
                  if (confirm(`Exit ${agent}?\n\nIts conversation is saved; you can resume it later. The pane stays open with a shell.`)) control("exit");
                }}
              >
                ⏻ Exit {agent} <span className="kbd">{agent === "claude" ? "Ctrl+C Ctrl+C" : "Ctrl+D"}</span>
              </div>
            </div>
          )}
        </span>
        {!isMember && source && !source.pending && <RefreshButton pane={paneId} agent={agent} working={status === "working"} />}
        {source && !source.pending && source.agent !== "antigravity" && (
          <button disabled={forking} onClick={() => fork()} title="Fork: a new agent next to this one, with this whole conversation so far">
            {forking ? "forking…" : "⑂ Fork"}
          </button>
        )}
        {(!blocked || menu) && (
          <button className={showTerm ? "on" : ""} onClick={() => ((termByCommand.current = false), setShowTerm((v) => !v))} title="Show the agent's live terminal (menus, approvals, output in progress)">
            {showTerm ? "hide terminal" : "terminal"}
          </button>
        )}
      </div>
      <Composer paneId={paneId} agent={agent} working={status === "working"} focused={focused && !blocked} disabled={blocked} disabledHint={menu ? "Choose an option above" : overlay ? "Answer the notice above first" : undefined} exited={!!exited} onSlash={() => ((termByCommand.current = true), setShowTerm(true))} onMessage={() => termByCommand.current && ((termByCommand.current = false), setShowTerm(false))} history={() => messageHistory(log.current.entries, sentLog.get(paneId))} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------

/**
 * A conversation to read, with nothing to type into: an archived agent's (paneId "archive:<id>"). The same entries
 * and folded steps as the chat view, earlier parts loaded on the way up.
 */
export function ReadOnlyChat({ paneId }: { paneId: string }) {
  const [source, setSource] = useState<ChatSource | null | undefined>(undefined);
  const [reason, setReason] = useState<string>();
  const log = useRef(new Log());
  const [version, bump] = useReducer((x: number) => x + 1, 0);
  const list = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const loading = useRef(false);
  const anchor = useRef<{ height: number; top: number } | undefined>(undefined);
  const chatId = useRef("");
  const first = useRef(true);
  const [hl, setHl] = useState(0);
  useEffect(() => onHighlighterReady(() => setHl(1)), []);
  useEffect(() => {
    const id = `c${++seq}`;
    log.current = new Log();
    first.current = true;
    setSource(undefined);
    const off = onChat(id, (m) => {
      if (m.type === "chat.prepend") {
        const el = list.current;
        anchor.current = el ? { height: el.scrollHeight, top: el.scrollTop } : undefined;
        log.current.prepend(m.ops);
        setMore(m.more);
        loading.current = false;
        return bump();
      }
      if (m.type === "chat.reset") {
        log.current = new Log();
        setSource(m.source);
        setReason(m.reason);
        setMore(!!m.more);
        loading.current = false;
      }
      log.current.apply(m.ops);
      bump();
    });
    chatId.current = id;
    send({ type: "chat.open", id, paneId });
    const offR = onReconnect(() => send({ type: "chat.open", id, paneId }));
    return () => {
      off();
      offR();
      send({ type: "chat.close", id });
    };
  }, [paneId]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const a = anchor.current;
    if (a) {
      anchor.current = undefined;
      el.scrollTop = a.top + (el.scrollHeight - a.height);
    } else if (first.current && log.current.entries.length) {
      // opened at its end, where it stopped
      first.current = false;
      el.scrollTop = el.scrollHeight;
    }
  }, [version]);
  const segs = useMemo(() => segments(log.current.entries), [version]);
  const earlier = () => {
    if (!more || loading.current || !chatId.current) return;
    loading.current = true;
    send({ type: "chat.more", id: chatId.current });
  };
  return (
    <div ref={list} className="chat read-only" onScroll={(e) => e.currentTarget.scrollTop < 400 && earlier()}>
      {source === undefined && <div className="chat-empty">Loading its conversation…</div>}
      {source === null && <div className="chat-empty">Its conversation cannot be shown: {reason ?? "no transcript found"}.</div>}
      {more && (
        <button className="chat-earlier" onClick={earlier}>
          Show earlier messages
        </button>
      )}
      {source && !segs.length && <div className="chat-empty">Nothing was said in this conversation.</div>}
      {segs.map((x) => (x.kind === "steps" ? <Steps key={x.key} tools={x.tools} /> : <Entry key={x.entry.key} block={x.entry.block} hl={hl} />))}
    </div>
  );
}
