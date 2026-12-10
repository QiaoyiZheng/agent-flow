// Archived agents: put away so a workspace shows only what is active. The sidebar lists them (folded, searchable);
// one opens as a conversation to read, with Restore (a new tab in its workspace, on that conversation) and Forget.

import { useEffect, useMemo, useState } from "react";
import type { ArchivedAgent } from "@af/core";
import { ARCHIVE_PREFIX } from "@af/core";
import { ReadOnlyChat } from "./AgentView";
import { api, failed, notify, useSel } from "./store";
import { ago, basename, kindColor } from "./view";

interface Settings {
  enabled: boolean;
  minutes: number;
}

/** Archive the agent in a pane (the pane header's button): it must be idle; the server says why when it is not. */
export function archivePane(pane: string, name: string) {
  return api<{ archived: ArchivedAgent }>("POST", "/archive", { pane })
    .then((r) => notify("info", `Archived ${r.archived.label}`, "Its conversation is kept. Find it under Archived in the sidebar; Restore brings it back."))
    .catch(failed(`Could not archive ${name}`));
}

export function ArchivedSection({ selectedWs, onRestored }: { selectedWs?: string; onRestored: (paneId: string) => void }) {
  const archived = useSel((s) => s.archived);
  const [open, setOpen] = useState(() => localStorage.getItem("af-archived-open") === "1");
  const [query, setQuery] = useState("");
  const [showing, setShowing] = useState<string>();
  const [settings, setSettings] = useState<Settings>();
  const [editing, setEditing] = useState(false);
  useEffect(() => localStorage.setItem("af-archived-open", open ? "1" : "0"), [open]);
  useEffect(() => {
    if (editing && !settings) api<{ settings: Settings }>("GET", "/archive").then((r) => setSettings(r.settings), () => {});
  }, [editing, settings]);
  const save = (patch: Partial<Settings>) => api<{ settings: Settings }>("POST", "/archive-settings", patch).then((r) => setSettings(r.settings), failed("Could not save"));

  const q = query.trim().toLowerCase();
  const rows = useMemo(() => {
    const hit = (a: ArchivedAgent) => !q || [a.label, a.agent, a.title ?? "", a.workspaceLabel, a.cwd, a.machine].some((x) => x.toLowerCase().includes(q));
    // the selected workspace's first, then the rest; newest first within each (the server's order)
    const mine = archived.filter((a) => a.workspace === selectedWs && hit(a));
    const rest = archived.filter((a) => a.workspace !== selectedWs && hit(a));
    return [...mine, ...rest];
  }, [archived, q, selectedWs]);
  const shown = showing ? archived.find((a) => a.id === showing) : undefined;
  if (!archived.length && !editing) return null;

  return (
    <>
      <div className="section-title archived-title" onClick={() => setOpen((v) => !v)}>
        <span>
          <span className="caret">{open ? "▾" : "▸"}</span> Archived <span className="archived-count">{archived.length}</span>
        </span>
        <button
          className="tab-add"
          title="When finished sessions are archived by themselves"
          onClick={(e) => {
            e.stopPropagation();
            setEditing((v) => !v);
          }}
        >
          ⚙
        </button>
      </div>
      {editing && (
        <div className="archived-settings">
          <label>
            <input type="checkbox" checked={settings?.enabled ?? true} onChange={(e) => save({ enabled: e.target.checked })} /> Archive finished task and team sessions after
          </label>
          <input type="number" min={1} value={settings?.minutes ?? 30} onChange={(e) => Number(e.target.value) > 0 && save({ minutes: Number(e.target.value) })} /> idle minutes
          <div className="proc-note">Only sessions another session started, with their results taken. Not the ones you talked with, and never your own sessions.</div>
        </div>
      )}
      {open && archived.length > 6 && <input className="archived-search" placeholder="Search archived agents" value={query} onChange={(e) => setQuery(e.target.value)} />}
      {open &&
        rows.map((a) => (
          <div key={a.id} className={`tree-row ws archived-row ${showing === a.id ? "active" : ""}`} onClick={() => setShowing(a.id)} title={`${a.agent} in ${a.cwd}${a.title ? `\n${a.title}` : ""}\narchived ${ago(a.at)} ago (${a.reason})`}>
            <span className="caret" style={{ color: kindColor(a.agent) }}>
              ●
            </span>
            <span className="name">{a.label}</span>
            <span className="meta">{a.machine === "local" ? a.workspaceLabel : `${a.machine} · ${a.workspaceLabel}`}</span>
          </div>
        ))}
      {open && q && !rows.length && <div className="archived-none">No archived agent matches.</div>}
      {shown && <ArchivedDialog a={shown} onClose={() => setShowing(undefined)} onRestored={onRestored} />}
    </>
  );
}

function ArchivedDialog({ a, onClose, onRestored }: { a: ArchivedAgent; onClose: () => void; onRestored: (paneId: string) => void }) {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  const restore = () => {
    setBusy(true);
    // placed first (the tab is there at once); the agent itself takes a few seconds to start
    api<{ paneId: string }>("POST", "/archive/restore", { ref: a.id, start: false })
      .then((r) => {
        onClose();
        onRestored(r.paneId);
        api("POST", "/pane/wake", { pane: r.paneId }).catch(failed(`Could not start ${a.label} again`));
      })
      .catch(failed(`Could not restore ${a.label}`))
      .finally(() => setBusy(false));
  };
  const forget = () => {
    if (!confirm(`Forget ${a.label}?\n\nIt leaves the archive and cannot be restored from here. Its conversation file stays where ${a.agent} wrote it.`)) return;
    api("POST", "/archive/remove", { ref: a.id }).then(onClose, failed("Could not forget it"));
  };
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal archived-dialog">
        <div className="archived-head">
          <span style={{ color: kindColor(a.agent) }}>●</span>
          <b>{a.label}</b>
          <span className="sub">
            {a.agent} · {a.machine === "local" ? "" : `${a.machine} · `}
            {a.workspaceLabel} · {basename(a.cwd)} · archived {ago(a.at)} ago ({a.reason})
          </span>
          <span className="spacer" />
          <button className="btn danger" onClick={forget}>
            Forget
          </button>
          <button className="btn primary" disabled={busy} onClick={restore} title={`A new tab in ${a.workspaceLabel}, with ${a.agent} on this conversation`}>
            {busy ? "Restoring…" : "Restore"}
          </button>
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
        {a.title && <div className="archived-task">{a.title}</div>}
        <div className="archived-chat">
          <ReadOnlyChat paneId={`${ARCHIVE_PREFIX}${a.id}`} />
        </div>
      </div>
    </div>
  );
}
