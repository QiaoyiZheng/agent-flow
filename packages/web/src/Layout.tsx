// Herdr's split layout for one tab: a binary tree of splits and panes. Dividers drag to resize; the new
// ratio is written back to Herdr, so the Herdr TUI shows the same layout.

import { AGENT_KINDS, NEW_AGENT_KINDS } from "@af/core";
import { archivePane } from "./Archive";
import { memo, useRef, useState } from "react";
import type { AgentKind, HPane, LayoutNode, ViewRec } from "@af/core";
import { api, failed } from "./store";
import { Terminal } from "./Terminal";
import { AgentView } from "./AgentView";
import { FileView, WebView } from "./Viewers";
import { OpenDialog } from "./Files";
import { createPortal } from "react-dom";
import { basename, kindColor } from "./view";

const isUrl = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);

export interface PaneCtx {
  panes: Map<string, HPane>;
  views: Record<string, ViewRec>;
  focused?: string;
  onFocus: (paneId: string) => void;
  /** Run agent names by pane, for nicer titles. */
  runAgents: Map<string, { name: string; kind: string; role?: string }>;
  /** Remote machines that are not connected right now: their panes show the last known layout, dimmed. */
  down: Map<string, { label: string; error?: string }>;
  leadPane?: string;
}

export function LayoutView({ tabId, root, zoomed, ctx }: { tabId: string; root: LayoutNode; zoomed: boolean; ctx: PaneCtx }) {
  if (zoomed && ctx.focused) return <PaneView paneId={ctx.focused} ctx={ctx} />;
  return <Node node={root} path={[]} tabId={tabId} ctx={ctx} />;
}

function Node({ node, path, tabId, ctx }: { node: LayoutNode; path: boolean[]; tabId: string; ctx: PaneCtx }) {
  const box = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number>();
  if (node.type === "pane") return <PaneView paneId={node.paneId} ctx={ctx} />;
  const row = node.direction === "right";
  const ratio = drag ?? node.ratio;
  const onDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const rect = box.current!.getBoundingClientRect();
    let last = node.ratio;
    const move = (ev: MouseEvent) => {
      const r = row ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
      last = Math.min(0.9, Math.max(0.1, r));
      setDrag(last);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.classList.remove(row ? "resizing-x" : "resizing-y");
      api("POST", "/layout/ratio", { tab: tabId, path, ratio: last })
        .catch(failed("That did not work"))
        .finally(() => setDrag(undefined));
    };
    document.body.classList.add(row ? "resizing-x" : "resizing-y");
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  return (
    <div ref={box} className={`split ${row ? "split-x" : "split-y"}`}>
      <div className="split-part" style={{ flexBasis: `${ratio * 100}%` }}>
        <Node node={node.first} path={[...path, false]} tabId={tabId} ctx={ctx} />
      </div>
      <div className={`divider ${row ? "v" : "h"} ${drag !== undefined ? "on" : ""}`} onMouseDown={onDown} />
      <div className="split-part" style={{ flexBasis: `${(1 - ratio) * 100}%` }}>
        <Node node={node.second} path={[...path, true]} tabId={tabId} ctx={ctx} />
      </div>
    </div>
  );
}

/**
 * One pane. Drawn again only when what it shows changed: its own pane, viewer, name, focus, or its machine's
 * connection. (The model keeps unchanged panes the same objects: core model-patch.ts.)
 */
const PaneView = memo(PaneViewInner, (a, b) => {
  const id = a.paneId;
  if (id !== b.paneId) return false;
  const x = a.ctx;
  const y = b.ctx;
  const ra = x.runAgents.get(id);
  const rb = y.runAgents.get(id);
  return x.panes.get(id) === y.panes.get(id) && x.views[id] === y.views[id] && (x.focused === id) === (y.focused === id) && x.down === y.down && x.leadPane === y.leadPane && ra?.name === rb?.name && ra?.kind === rb?.kind && x.onFocus === y.onFocus;
});

function PaneViewInner({ paneId, ctx }: { paneId: string; ctx: PaneCtx }) {
  const p = ctx.panes.get(paneId);
  const view = ctx.views[paneId];
  const runAgent = ctx.runAgents.get(paneId);
  // an agent that exited: Herdr reports none, its conversation is remembered (the chat view still shows it)
  const kind = p?.agent ?? p?.lastAgent;
  const [menu, setMenu] = useState(false);
  const focused = ctx.focused === paneId;
  const renderable = !view && (AGENT_KINDS as readonly string[]).includes(kind ?? runAgent?.kind ?? "");
  const [raw, setRaw] = useState(() => localStorage.getItem(`af-raw:${paneId}`) === "1");
  const toggleRaw = () => {
    localStorage.setItem(`af-raw:${paneId}`, raw ? "0" : "1");
    setRaw(!raw);
  };
  const split = (direction: "right" | "down", extra: Record<string, unknown> = {}) =>
    api("POST", "/pane/split", { pane: paneId, direction, ...extra }).then((r) => r?.paneId && ctx.onFocus(r.paneId), failed("That did not work"));
  // the Open dialog: next to this pane ("split"), or in this viewer instead of what it shows ("replace")
  const [opening, setOpening] = useState<"split" | "replace">();
  const openStart = view && !isUrl(view.target) ? view.target : (p?.cwd ?? "~");
  const openTarget = (target: string) =>
    opening === "replace"
      ? api("POST", "/show", { target, in: paneId }).catch(failed("That did not work"))
      : api("POST", "/show", { target, of: paneId }).then((r) => ctx.onFocus(r.paneId), failed("That did not work"));

  let icon = "$";
  let title = p ? basename(p.cwd) : paneId;
  let color: string | undefined;
  let status: string | undefined;
  if (view) {
    icon = isUrl(view.target) ? "◎" : "≡";
    title = isUrl(view.target) ? view.target.replace(/^https?:\/\//, "") : basename(view.target);
  } else if (runAgent) {
    icon = "●";
    title = `${runAgent.name}${paneId === ctx.leadPane && runAgent.name !== "lead" ? " · lead" : ""}`;
    color = kindColor(runAgent.kind);
    status = p?.background && (p.agentStatus === "done" || p.agentStatus === "idle") ? "background" : p?.agentStatus;
  } else if (kind) {
    icon = "●";
    title = p?.agentName ?? p?.label ?? kind;
    color = kindColor(kind);
    // done/idle while it waits on background work: still at work
    status = !p?.agent ? "exited" : p.background && (p.agentStatus === "done" || p.agentStatus === "idle") ? "background" : p.agentStatus;
  } else if (p?.label) title = p.label;

  return (
    <div className={`pane ${focused ? "focused" : ""}`} onMouseDown={() => ctx.onFocus(paneId)}>
      {opening &&
        createPortal(
          <OpenDialog
            start={openStart}
            machine={p && p.machine !== "local" ? p.machine : undefined}
            title={opening === "replace" ? "Show in this pane" : `Open next to ${title}`}
            onOpen={openTarget}
            onClose={() => setOpening(undefined)}
          />,
          document.body,
        )}
      <div className="pane-head">
        <span className="ic" style={color ? { color } : undefined}>
          {icon}
        </span>
        <span className="title" title={view?.target ?? p?.cwd}>
          {title}
        </span>
        {(runAgent || kind) && <span className="kind" style={{ color }}>{runAgent?.kind ?? kind}</span>}
        {status && (
          <span className={`st st-${status}`} title={status === "background" ? `${p?.background} background task${p?.background === 1 ? "" : "s"} still running (a Monitor or a background command): the turn ended, the work did not` : undefined}>
            {status === "background" ? `background · ${p?.background}` : status}
          </span>
        )}
        <span className="spacer" />
        {renderable && (
          <span className="view-toggle" title="Rendered output or the raw terminal">
            <button className={!raw ? "on" : ""} onClick={() => raw && toggleRaw()}>
              rendered
            </button>
            <button className={raw ? "on" : ""} onClick={() => !raw && toggleRaw()}>
              terminal
            </button>
          </span>
        )}
        <span className="pane-id">{paneId}</span>
        <button title="Split right (shell)" onClick={() => split("right")}>
          ◫
        </button>
        <button title="Split down (shell)" onClick={() => split("down")}>
          ⊟
        </button>
        <span className="menu-wrap">
          <button title="Open an agent or file next to this pane" onClick={() => setMenu((m) => !m)}>
            ＋
          </button>
          {menu && (
            <div className="menu" onMouseLeave={() => setMenu(false)}>
              {NEW_AGENT_KINDS.map((k) => (
                <div key={k} className="item" onClick={() => (setMenu(false), split("right", { kind: "agent", agentKind: k }))}>
                  <span style={{ color: kindColor(k) }}>●</span> {k} agent, right
                </div>
              ))}
              {p && (
                <div className="item" onClick={() => (setMenu(false), setOpening("split"))}>
                  ≡ open a file, folder or page, right…
                </div>
              )}
              {view && (
                <div className="item" onClick={() => (setMenu(false), setOpening("replace"))}>
                  ↺ show something else here…
                </div>
              )}
            </div>
          )}
        </span>
        {p && !view && (p.agent || p.lastAgent) && (
          <button title={`Archive ${title}: its process stops and this pane closes; its conversation is kept, and Restore (sidebar, Archived) brings it back`} onClick={() => archivePane(paneId, title)}>
            ⤓
          </button>
        )}
        {/* closes right away, without an "are you sure" (users asked for it gone) */}
        <button title={p?.agent ? `Close pane (stops ${p.agent})` : "Close pane"} onClick={() => api("POST", "/pane/close", { pane: paneId }).catch(failed("That did not work"))}>
          ✕
        </button>
      </div>
      <div className="pane-body">
        {p && ctx.down.has(p.machine) && (
          <div className="pane-down">
            <div>
              Reconnecting to {ctx.down.get(p.machine)!.label}…
              {ctx.down.get(p.machine)!.error && <div className="sub">{ctx.down.get(p.machine)!.error}</div>}
            </div>
          </div>
        )}
        {view ? (
          isUrl(view.target) ? <WebView url={view.target} /> : <FileView path={view.target} paneId={paneId} machine={view.machine} />
        ) : renderable && !raw ? (
          <AgentView paneId={paneId} agent={title} status={p?.agentStatus} background={p?.background} asleep={p?.asleep} exited={!p?.agent && !!p?.lastAgent} focused={focused} onForked={(id) => ctx.onFocus(id)} />
        ) : (
          <Terminal paneId={paneId} autoFocus={focused} />
        )}
      </div>
    </div>
  );
}
