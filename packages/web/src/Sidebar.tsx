import { useEffect, useMemo, useRef, useState } from "react";
import { kindColor } from "./view";
import { ArchivedSection } from "./Archive";
import type { Attention, HPane, HerdrModel, TeamState, TeamSummary } from "@af/core";
import { isApproval } from "@af/core";
import { APP_LABEL, api, failed, notify as notifyUser, useSel } from "./store";
import { OpenButtons } from "./Viewers";

const KIND_LABEL: Record<Attention["kind"], string> = {
  approval: "needs your approval",
  loop_limit: "round limit reached",
  exited: "member stopped",
  startup: "did not start",
  unhandled: "router left items",
  notice_ignored: "queue not read",
  report: "team report",
  error: "error",
};

const statusDot = (s: string) =>
  s === "working" ? "active" : s === "blocked" ? "blocked-dot" : s === "idle" || s === "done" ? "quiet" : s === "exited" ? "stopped" : "";

export function Sidebar({
  herdr,
  teams,
  team,
  hidden,
  selectedWs,
  onSelectWs,
  onSelectPane,
  onSelectTeam,
  onNew,
  onNeed,
  seen,
  onSeen,
  folded,
  onFold,
  onGoToPane,
}: {
  /** Show a pane that was just made (an archived agent restored). */
  onGoToPane: (paneId: string) => void;
  herdr?: HerdrModel;
  teams: TeamSummary[];
  team?: TeamState;
  /** Folded to a narrow strip: Needs you still runs (its count shows there, its notifications still come). */
  folded?: boolean;
  onFold?: (folded: boolean) => void;
  hidden: Set<string>;
  selectedWs?: string;
  onSelectWs: (id: string) => void;
  onSelectPane: (workspaceId: string, tabId: string, paneId: string) => void;
  onSelectTeam: (teamId: string) => void;
  onNew: (machine?: string) => void;
  onNeed: (n: Need) => void;
  /** When the user last saw each pane (statusAt of the "done" they saw). */
  seen: Record<string, string>;
  onSeen: (paneId: string, at: string) => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<string>();
  const [renaming, setRenaming] = useState<string>();
  const [adding, setAdding] = useState(false);
  // ◆ on a workspace: its router team, else a team a session in it leads (with work handed out)
  const teamOf = new Map<string, TeamSummary>();
  for (const r of [...teams].reverse()) if (r.workspace && !r.stopped && (r.mode === "router" || r.tickets > 0) && (!teamOf.has(r.workspace) || r.mode === "router")) teamOf.set(r.workspace, r);
  const liveWs = new Set(herdr?.workspaces.map((w) => w.id));
  const pastTeams = teams.filter((r) => (!r.workspace || !liveWs.has(r.workspace)) && r.tickets > 0);
  const toggle = (id: string, def: boolean) => setCollapsed((c) => ({ ...c, [id]: !(c[id] ?? def) }));

  const [needCount, setNeedCount] = useState(0);
  const needsYou = <NeedsYou herdr={herdr} teams={teams} hidden={hidden} seen={seen} onSeen={onSeen} onNeed={onNeed} onCount={setNeedCount} onFold={onFold && (() => onFold(true))} />;
  if (folded)
    return (
      <aside className="side folded">
        <button className="fold-btn" title="Show the machines and Needs you" onClick={() => onFold?.(false)}>
          »
        </button>
        {needCount > 0 && (
          <button className="rail-count" title={`${needCount} need${needCount === 1 ? "s" : ""} you: show them`} onClick={() => onFold?.(false)}>
            {needCount}
          </button>
        )}
        <span className="rail-label">Machines</span>
        <div style={{ display: "none" }}>{needsYou}</div>
      </aside>
    );

  return (
    <aside className="side">
      {needsYou}

      <div className="tree">
        <div className="section-title" style={{ padding: "10px 14px 6px" }}>
          <span>Machines</span>
          <span style={{ display: "flex", gap: 2 }}>
            <button className="tab-add" style={{ margin: 0, padding: "0 6px" }} onClick={() => setAdding((v) => !v)} title="Add an SSH machine">
              + machine
            </button>
            <button className="tab-add" style={{ margin: 0, padding: "0 6px" }} onClick={() => onNew()} title="New run or workspace">
              + new
            </button>
          </span>
        </div>
        {adding && <AddMachine onDone={() => setAdding(false)} />}
        {herdr?.machines.map((m) => {
          const label = (id: string) => herdr.machines.find((x) => x.id === id)?.label ?? id;
          // remote machines start collapsed and connect when expanded
          const open = !(collapsed[m.id] ?? !m.local);
          const workspaces = herdr.workspaces.filter((w) => w.machine === m.id && !hidden.has(w.id));
          const expand = () => {
            toggle(m.id, !m.local);
            if (!m.local && !open && m.state !== "online") api("POST", "/machine/connect", { machine: m.id }).catch(() => {});
          };
          return (
            <div key={m.id} className={m.local ? "" : "remote-machine"}>
              <div className={`tree-row machine ${m.local ? "" : "remote"}`} onClick={expand} title={m.local ? undefined : `${m.target}${m.error ? ` — ${m.error}` : ""}`}>
                <span className="caret">{open ? "▾" : "▸"}</span>
                {!m.local && <span className={`dot m-${m.state}`} />}
                <span className="name">{m.label}</span>
                {!m.local && (
                  <span className="meta" title={m.aliasOf ? `The same Herdr as ${label(m.aliasOf)}, through another SSH route (${m.target}). Its workspaces are under ${label(m.aliasOf)}; this route is used when that one's connection is down.` : m.via ? `Its own connection is down; reached through ${label(m.via)}` : undefined}>
                    {m.aliasOf
                      ? `route to ${label(m.aliasOf)}`
                      : m.via
                        ? `via ${label(m.via)}`
                        : m.state === "connecting"
                          ? workspaces.length
                            ? "reconnecting…"
                            : "connecting…"
                          : m.state === "error"
                            ? "retrying"
                            : ""}
                  </span>
                )}
                <span className="row-actions" onClick={(e) => e.stopPropagation()}>
                  {(m.local || m.state === "online") && !m.aliasOf && (
                    <button title={`New workspace on ${m.label}`} onClick={() => onNew(m.id)}>
                      +
                    </button>
                  )}
                  {!m.local && (
                    <RowMenu id={`m:${m.id}`} open={menu} setOpen={setMenu}>
                      {m.state !== "online" && <div className="item" onClick={() => api("POST", "/machine/connect", { machine: m.id }).catch(failed("That did not work"))}>{m.state === "offline" ? "Connect" : "Retry now"}</div>}
                      {m.state !== "offline" && (
                        <div className="item" onClick={() => api("POST", "/machine/disconnect", { machine: m.id }).catch(failed("That did not work"))}>
                          Disconnect
                        </div>
                      )}
                      <div
                        className="item danger"
                        onClick={() => {
                          if (confirm(`Remove ${m.label} (${m.target}) from the machine list?\n\nIt is removed from Herdr's list too. Its Herdr server and the agents running there keep running; add it again to get back to them.`))
                            api("POST", "/machine/remove", { machine: m.id }).catch(failed("That did not work"));
                        }}
                      >
                        Remove machine…
                      </div>
                    </RowMenu>
                  )}
                </span>
              </div>
              {!m.local && m.state === "error" && (
                <div className="tree-note err">
                  {m.error}
                  <button className="c-more" style={{ marginLeft: 6 }} onClick={() => api("POST", "/machine/connect", { machine: m.id }).catch(() => {})}>
                    retry
                  </button>
                </div>
              )}
              {open && !m.local && m.state === "connecting" && <div className="tree-note">connecting over SSH…</div>}
              {open &&
                !m.local &&
                m.state !== "online" &&
                workspaces.length > 0 && <div className="tree-note">Last known workspaces; reconnecting{m.error ? `: ${m.error}` : "…"}</div>}
              {open &&
                workspaces.map((w) => {
                  const r = teamOf.get(w.id);
                  const panes = herdr.panes.filter((p) => p.workspaceId === w.id);
                  const agents = panes.filter((p) => p.agent);
                  return (
                    <div key={w.id} className={!m.local && m.state !== "online" ? "stale" : ""}>
                      <div className={`tree-row ws ${w.id === selectedWs ? "active" : ""}`} onClick={() => onSelectWs(w.id)}>
                        <span className={`dot ${statusDot(w.agentStatus)}`} title={`${agents.length} agent${agents.length === 1 ? "" : "s"} · ${w.agentStatus}`} />
                        {renaming === w.id ? (
                          <RenameInput
                            value={w.label}
                            onDone={(label) => {
                              setRenaming(undefined);
                              if (label !== undefined && label.trim() && label.trim() !== w.label)
                                api("POST", "/workspace/rename", { workspace: w.id, label }).catch(failed("Could not rename the workspace"));
                            }}
                          />
                        ) : (
                          <span
                            className="name"
                            title="Double-click to rename"
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              if (m.local || m.state === "online") setRenaming(w.id);
                            }}
                          >
                            {w.label}
                          </span>
                        )}
                        {r && <span className="run-tag" title={r.mode === "router" ? `agent team ${r.name} (${r.id})` : `a session here hands out work (team ${r.id})`}>{r.mode === "router" ? "◆" : "◇"} {r.mode === "router" ? r.name : r.tickets}</span>}
                        <span className="row-gap" />
                        <span className="row-actions" onClick={(e) => e.stopPropagation()}>
                          <RowMenu id={`w:${w.id}`} open={menu} setOpen={setMenu}>
                            {(m.local || m.state === "online") && (
                              <div className="item" onClick={() => setRenaming(w.id)}>
                                Rename…
                              </div>
                            )}
                            <div
                              className="item danger"
                              onClick={() => {
                                const what = [agents.length ? `${agents.length} agent${agents.length > 1 ? "s" : ""}` : "", `${panes.length} pane${panes.length > 1 ? "s" : ""}`].filter(Boolean).join(", ");
                                if (confirm(`Close workspace "${w.label}" on ${m.label}?\n\nThis stops everything running in it (${what})${r ? `, and stops team ${r.name}` : ""}.`))
                                  api("POST", "/workspace/close", { workspace: w.id }).catch(failed("That did not work"));
                              }}
                            >
                              Close workspace…
                            </div>
                          </RowMenu>
                        </span>
                      </div>
                      <ActiveAgents agents={agents} selected={w.id === selectedWs} onPick={(x) => onSelectPane(x.workspaceId, x.tabId, x.id)} />
                    </div>
                  );
                })}
            </div>
          );
        })}
        {pastTeams.length > 0 && (
          <>
            <div className="section-title" style={{ padding: "14px 14px 6px" }}>
              <span>Past teams</span>
            </div>
            {pastTeams.slice(0, 30).map((r) => (
              <div key={r.id} className={`tree-row ws ${team?.meta?.id === r.id ? "active" : ""}`} onClick={() => onSelectTeam(r.id)}>
                <span className="caret">·</span>
                <span className="dot stopped" />
                <span className="name">{r.mode === "router" ? `◆ ${r.name}` : r.name}</span>
                <span className="meta">{r.cwd.split("/").at(-1)}</span>
              </div>
            ))}
          </>
        )}
        <ArchivedSection selectedWs={selectedWs} onRestored={onGoToPane} />
      </div>
    </aside>
  );
}

function RowMenu({ id, open, setOpen, children }: { id: string; open?: string; setOpen: (id?: string) => void; children: React.ReactNode }) {
  const on = open === id;
  return (
    <span className="menu-wrap">
      <button className="kebab" title="More" onClick={() => setOpen(on ? undefined : id)}>
        ⋮
      </button>
      {on && (
        <div className="menu" onMouseLeave={() => setOpen(undefined)} onClick={() => setOpen(undefined)}>
          {children}
        </div>
      )}
    </span>
  );
}

function AddMachine({ onDone }: { onDone: () => void }) {
  const [target, setTarget] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    api("POST", "/machine/add", { target, label: label || undefined })
      .then(onDone)
      .catch((err) => setError(err.message))
      .finally(() => setBusy(false));
  };
  return (
    <form className="add-machine" onSubmit={submit}>
      <input className="text" autoFocus placeholder="SSH target: myhost or user@host" value={target} onChange={(e) => setTarget(e.target.value)} />
      <input className="text" placeholder="Name (optional)" value={label} onChange={(e) => setLabel(e.target.value)} />
      <div style={{ display: "flex", gap: 6 }}>
        <button className="btn primary" disabled={busy || !target.trim()}>
          {busy ? "Adding…" : "Add"}
        </button>
        <button type="button" className="btn" onClick={onDone}>
          Cancel
        </button>
      </div>
      <div className="hint">Saved in Herdr's machine list. SSH must work without a password prompt.</div>
      {error && (
        <div className="hint err">
          {error}
          {/approv|install|interactive|confirm/i.test(error) && (
            <>
              {" "}
              <button
                type="button"
                className="c-more"
                onClick={() =>
                  api("POST", "/machine/setup-in-shell", { target, label: label || undefined })
                    .then(() => notifyUser("info", "The setup command is waiting in the persistent shell (ctrl+` to open it). Answer its questions there."))
                    .catch(failed("That did not work"))
                }
              >
                Run the setup in the persistent shell
              </button>
            </>
          )}
        </div>
      )}
    </form>
  );
}

/** Edit a name in place: Enter or leaving the field saves, Esc cancels. */
function RenameInput({ value, onDone }: { value: string; onDone: (label: string | undefined) => void }) {
  const [text, setText] = useState(value);
  const done = useRef(false);
  const finish = (label: string | undefined) => {
    if (done.current) return;
    done.current = true;
    onDone(label);
  };
  return (
    <input
      className="rename-input"
      autoFocus
      value={text}
      onFocus={(e) => e.currentTarget.select()}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => finish(text)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) finish(text);
        else if (e.key === "Escape") finish(undefined);
      }}
    />
  );
}

/** One thing waiting on the user, from any run, workspace or machine. */
export interface Need {
  key: string;
  kind: "attention" | "blocked" | "finished" | "delivery";
  /** delivery: the document and its record. */
  path?: string;
  deliveryId?: string;
  agentPane?: string;
  label: string;
  where: string;
  text: string;
  at: string;
  paneId?: string;
  workspace?: string;
  teamId?: string;
  attentionId?: string;
  /** For "finished": the status time to mark seen. */
  statusAt?: string;
}

/** Desktop notifications: what comes within NOTE_GATHER is one notification; each closes by itself after NOTE_LIFE. */
const NOTE_GATHER = 1500;
const NOTE_LIFE = 60_000;
/** A "finished" item leaves Needs you by itself this long after the agent finished. */
const FINISHED_LIFE = 20 * 60_000;

function NeedsYou({
  herdr,
  teams,
  hidden,
  seen,
  onSeen,
  onNeed,
  onCount,
  onFold,
}: {
  herdr?: HerdrModel;
  teams: TeamSummary[];
  hidden: Set<string>;
  seen: Record<string, string>;
  onSeen: (paneId: string, at: string) => void;
  onNeed: (n: Need) => void;
  onCount?: (n: number) => void;
  onFold?: () => void;
}) {
  const [questions, setQuestions] = useState<Record<string, string>>({});
  // the clock for finished items that expire (once a minute is close enough)
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const dispatchers = useSel((s) => s.dispatchers);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const online = (p: HPane) => {
    const m = herdr?.machines.find((x) => x.id === p.machine);
    return !!m && (m.local || m.state === "online");
  };
  const wsLabel = (wsId?: string) => {
    const w = herdr?.workspaces.find((x) => x.id === wsId);
    const m = w && herdr?.machines.find((x) => x.id === w.machine);
    return w ? (m && !m.local ? `${m.label} / ${w.label}` : w.label) : "";
  };
  const blocked = useMemo(() => (herdr?.panes ?? []).filter((p) => p.agent && (p.agentStatus === "blocked" || p.asking) && !hidden.has(p.workspaceId) && online(p)), [herdr, hidden]);
  // the question's own text in the key: two dialogs in a row can have the same statusAt
  const qKey = (p: HPane) => `${p.id}@${p.statusAt ?? ""}@${p.asking ?? ""}`;
  const blockedKey = blocked.map(qKey).join(",");

  // the question each waiting agent asks (what the rendered view's question card shows)
  useEffect(() => {
    for (const p of blocked) {
      if (p.asking) continue; // the server sent its question
      const k = qKey(p);
      if (k in questions) continue;
      setQuestions((q) => ({ ...q, [k]: "" }));
      api<{ menu: { question: string[] } | null; overlay: { lines: string[] } | null }>("GET", "/pane/menu", { pane: p.id, run: undefined })
        .then((r) => {
          // box-drawing characters from a dialog's edge are not part of its question
          const text = (r.menu?.question.join(" ") || r.overlay?.lines.find((l) => l.trim()) || "").replace(/[─-╿▀-▟]/g, " ").replace(/\s+/g, " ").trim();
          setQuestions((q) => ({ ...q, [k]: text }));
        })
        .catch(() => {});
    }
  }, [blockedKey]);

  const needs: Need[] = [];
  // panes of team members and routers: their manager deals with their results and their questions about the task
  const managed = new Set<string>();
  for (const r of teams) {
    if (r.stopped) continue;
    for (const p of r.memberPanes) managed.add(p);
    if (r.mode === "router" && r.managerPane) managed.add(r.managerPane);
  }
  for (const r of teams) {
    if (r.stopped) continue;
    for (const a of r.needs ?? []) {
      needs.push({
        key: `a:${r.id}:${a.id}`,
        kind: "attention",
        label: `${KIND_LABEL[a.kind] ?? a.kind}${a.member ? ` · ${a.member}` : a.ticket ? ` · ${a.ticket}` : ""}`,
        where: `${wsLabel(r.workspace) || r.cwd.split("/").at(-1)} · ${r.mode === "router" ? `team ${r.name}` : `${r.name}'s tasks`}`,
        text: a.text,
        at: a.at,
        paneId: a.paneId,
        workspace: r.workspace,
        teamId: r.id,
        attentionId: a.id,
      });
    }
  }
  // members whose trust or permission prompt (or notice) their manager answers for you: not yours meanwhile
  const answering = new Set(teams.filter((r) => !r.stopped).flatMap((r) => r.answering ?? []));
  for (const p of blocked) {
    const q = p.asking || questions[qKey(p)];
    // a member's question about its task goes to its manager; a permission prompt is yours, unless you let its
    // manager answer those
    if (managed.has(p.id) && q && !isApproval(q)) continue;
    if (answering.has(p.id)) continue;
    needs.push({ key: `b:${p.id}`, kind: "blocked", label: `waiting for an answer · ${p.agentName ?? p.agent}`, where: wsLabel(p.workspaceId), text: q || p.title || "Open it to answer.", at: p.statusAt ?? "", paneId: p.id, workspace: p.workspaceId });
  }
  for (const p of herdr?.panes ?? []) {
    // waiting on background work (a Monitor, a background command) is not finished
    if (!p.agent || p.agentStatus !== "done" || p.background || !p.statusAt || hidden.has(p.workspaceId) || !online(p)) continue;
    if ((seen[p.id] ?? "") >= p.statusAt) continue;
    if (now - Date.parse(p.statusAt) > FINISHED_LIFE) continue; // finished long ago: it goes by itself
    if (managed.has(p.id)) continue; // members and routers report to whoever manages them
    // dispatched by a session (a member of a team, or a worker of a run from before teams, also when that team or
    // run is no longer loaded): the session that sent it deals with its result
    if (p.agentName && dispatchers.some((id) => p.agentName!.startsWith(`${id}-`))) continue;
    needs.push({ key: `f:${p.id}`, kind: "finished", label: `finished · ${p.agentName ?? p.agent}`, where: wsLabel(p.workspaceId), text: p.title ?? "", at: p.statusAt, paneId: p.id, workspace: p.workspaceId, statusAt: p.statusAt });
  }
  const rank = (n: Need) => (n.kind === "finished" ? 1 : 0);
  needs.sort((a, b) => rank(a) - rank(b) || b.at.localeCompare(a.at));

  // reminders: a desktop notification for what is new while you are elsewhere, and the count in the tab title.
  // What comes within NOTE_GATHER makes one notification that names each item: macOS shows notifications that come
  // together as one stack, so two agents finishing at once looked like one. A notification closes when all its items
  // are dealt with, or after NOTE_LIFE (Notification Center keeps them otherwise; Needs you and the title still count).
  const [notify, setNotify] = useState(() => (typeof Notification !== "undefined" && Notification.permission === "granted" ? localStorage.getItem("af-notify") !== "0" : false));
  const notified = useRef<Set<string> | undefined>(undefined);
  const opened = useRef(Date.now());
  const gathering = useRef<{ items: Need[]; timer?: ReturnType<typeof setTimeout> }>({ items: [] });
  const shown = useRef<{ note: Notification; keys: string[] }[]>([]);
  const live = useRef(new Set<string>());
  const needKey = (n: Need) => `${n.key}@${n.statusAt ?? n.at}`;
  const post = () => {
    const g = gathering.current;
    const items = g.items.filter((n) => live.current.has(needKey(n)));
    gathering.current = { items: [] };
    if (!items.length || document.hasFocus() || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const who = (n: Need) => (n.kind === "finished" ? n.label.replace(/^finished · /, "") : n.label);
    const one = items.length === 1 ? items[0]! : undefined;
    const title = one ? (one.kind === "finished" ? `${who(one)} finished` : one.label) : items.every((n) => n.kind === "finished") ? `${items.length} agents finished` : `${items.length} things need you`;
    const body = one ? [one.where, one.text].filter(Boolean).join(" — ").slice(0, 180) : items.map((n) => [who(n), n.where, n.text].filter(Boolean).join(" · ").slice(0, 90)).join("\n");
    try {
      const keys = items.map(needKey);
      const note = new Notification(title, { body, tag: keys.join(","), silent: false });
      note.onclick = () => (window.focus(), onNeed(items[0]!), note.close());
      shown.current.push({ note, keys });
      setTimeout(() => note.close(), NOTE_LIFE);
    } catch {}
  };
  useEffect(() => {
    document.title = needs.length ? `(${needs.length}) agent-flow` : "agent-flow";
    onCount?.(needs.length);
    const keys = needs.map(needKey);
    live.current = new Set(keys);
    // dealt with (opened, marked seen, answered): its notification goes too
    shown.current = shown.current.filter((s) => s.keys.some((k) => live.current.has(k)) || (s.note.close(), false));
    if (!notified.current) {
      notified.current = new Set(keys); // what is waiting when the page opens is not news
      return;
    }
    for (const n of needs) {
      const k = needKey(n);
      if (notified.current.has(k)) continue;
      notified.current.add(k);
      // finished before this page opened: not news either (machines connect, and the list fills, after it opens)
      if (n.kind === "finished" && Date.parse(n.at) < opened.current - 5000) continue;
      if (!notify) continue;
      const g = gathering.current;
      g.items.push(n);
      g.timer ??= setTimeout(post, NOTE_GATHER);
    }
  }, [needs.map(needKey).join(",")]);
  const bell = () => {
    if (typeof Notification === "undefined") return notifyUser("warn", "This browser cannot show notifications");
    if (Notification.permission === "denied") return notifyUser("warn", "Notifications are blocked for this page", "Allow them in the browser's site settings, then click the bell again.");
    if (Notification.permission === "default")
      return void Notification.requestPermission().then((p) => {
        localStorage.setItem("af-notify", p === "granted" ? "1" : "0");
        setNotify(p === "granted");
      });
    localStorage.setItem("af-notify", notify ? "0" : "1");
    setNotify(!notify);
  };

  return (
    <div className="section needs-section">
      <div className="section-title">
        <span>Needs you</span>
        <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span className="menu-wrap">
            <button className="bell gear" title="How documents agents hand over open (Obsidian, VS Code, by themselves or with a click)" onClick={() => setSettingsOpen((v) => !v)}>
              ⚙
            </button>
            {settingsOpen && <OpenSettingsMenu onClose={() => setSettingsOpen(false)} />}
          </span>
          <button className={`bell ${notify ? "on" : ""}`} onClick={bell} title={notify ? "Desktop notifications are on: when an agent finishes or asks while you are elsewhere. Click to turn off." : "Turn on desktop notifications: when an agent finishes or asks while you are elsewhere"}>
            {notify ? "🔔" : "🔕"}
          </button>
          <span className={`count ${needs.length ? "" : "zero"}`}>{needs.length}</span>
          {onFold && (
            <button className="fold-btn inline" title="Fold this column to a narrow strip" onClick={onFold}>
              «
            </button>
          )}
        </span>
      </div>
      {!needs.length && <div className="empty">Nothing waiting on you.</div>}
      <div className="needs-list">
        {needs.map((n) => (
          <div key={n.key} className={`needs ${n.kind}`} onClick={() => onNeed(n)} title={n.text}>
            <div className="k">
              <span>{n.label}</span>
              {n.kind !== "blocked" && (
                <button
                  className="x"
                  title={n.kind === "finished" ? "Mark as seen" : "Dismiss"}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (n.kind === "finished") onSeen(n.paneId!, n.statusAt!);
                    else if (n.kind === "delivery") {
                      if (n.agentPane && n.statusAt) onSeen(n.agentPane, n.statusAt);
                      api("POST", "/deliver/done", { id: n.deliveryId, run: undefined }).catch(failed("That did not work"));
                    }
                    else api("POST", "/attention/dismiss", { id: n.attentionId, team: n.teamId }).catch(failed("That did not work"));
                  }}
                >
                  ✕
                </button>
              )}
            </div>
            {n.where && <div className="w">{n.where}</div>}
            {n.text && <div className="t">{n.text}</div>}
            {n.kind === "delivery" && n.path && (
              <div className="needs-open" onClick={(e) => e.stopPropagation()} onClickCapture={() => n.agentPane && n.statusAt && onSeen(n.agentPane, n.statusAt)}>
                <OpenButtons path={n.path} delivery={n.deliveryId} />
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** How documents agents hand over open: by themselves or with a click, and in which app for each kind of file. */
function OpenSettingsMenu({ onClose }: { onClose: () => void }) {
  const s = useSel((x) => x.openSettings);
  const apps = useSel((x) => x.apps);
  const set = (patch: Record<string, unknown>) => api("POST", "/open-settings", { settings: patch, run: undefined }).catch(failed("Could not save the setting"));
  if (!s) return null;
  const choice = (key: "markdown" | "text" | "document", label: string, options: ("vscode" | "obsidian" | "default")[]) => (
    <label className="os-row">
      <span>{label}</span>
      <select value={s[key]} onChange={(e) => set({ [key]: e.target.value })}>
        {options
          .filter((o) => apps[o] !== false)
          .map((o) => (
            <option key={o} value={o}>
              {o === "default" ? "its default app" : APP_LABEL[o]}
            </option>
          ))}
      </select>
    </label>
  );
  return (
    <div className="menu open-settings" onMouseLeave={onClose}>
      <div className="os-title">When an agent hands over a document</div>
      <label className="os-row radio">
        <input type="radio" checked={!s.auto} onChange={() => set({ auto: false })} />
        <span>Buttons under the agent's reply; I open it with a click</span>
      </label>
      <label className="os-row radio">
        <input type="radio" checked={s.auto} onChange={() => set({ auto: true })} />
        <span>Open it in its app right away</span>
      </label>
      <div className="os-sep" />
      {choice("markdown", "Markdown (.md)", ["obsidian", "vscode", "default"])}
      {choice("text", "Text, code, LaTeX", ["vscode", "default"])}
      {choice("document", "Slides, Word, PDF…", ["default", "vscode"])}
      <div className="os-hint">Files on a remote machine open in VS Code (Remote-SSH).</div>
    </div>
  );
}

const AGENT_RANK: Record<string, number> = { blocked: 0, done: 1, working: 2, idle: 3 };

/**
 * A workspace's active agents, the ones that need the user first: asking, finished, working, then idle. Stopped
 * (asleep) ones are counted, not listed; archived ones are under Archived. A workspace that is not the selected one
 * lists only those that ask or have finished.
 */
function ActiveAgents({ agents, selected, onPick }: { agents: HPane[]; selected: boolean; onPick: (p: HPane) => void }) {
  const [all, setAll] = useState(false);
  const rank = (p: HPane) => (p.asking ? 0 : (AGENT_RANK[p.agentStatus] ?? 4));
  const awake = agents.filter((p) => !p.asleep).sort((a, b) => rank(a) - rank(b) || (b.statusAt ?? "").localeCompare(a.statusAt ?? ""));
  const asleep = agents.length - awake.length;
  const wanted = selected ? awake : awake.filter((p) => rank(p) <= 1);
  const shown = all ? wanted : wanted.slice(0, 6);
  if (!shown.length && !(selected && asleep)) return null;
  return (
    <>
      {shown.map((p) => (
        <div key={p.id} className="tree-row agent" onClick={() => onPick(p)} title={`${p.agent} · ${p.asking ? "asking" : p.agentStatus}${p.title ? `\n${p.title}` : ""}`}>
          <span className={`dot ${p.asking || p.agentStatus === "blocked" ? "blocked-dot" : statusDot(p.agentStatus)}`} />
          <span className="name">{p.agentName ?? p.title ?? p.agent}</span>
          <span className="meta" style={{ color: kindColor(p.agent ?? "") }}>
            {p.agent}
          </span>
        </div>
      ))}
      {selected && (wanted.length > shown.length || asleep > 0 || all) && (
        <div className="tree-row agent agent-more" onClick={() => setAll((v) => !v)}>
          <span className="name">{[wanted.length > shown.length ? `${wanted.length - shown.length} more` : all && wanted.length > 6 ? "show fewer" : "", asleep ? `${asleep} asleep` : ""].filter(Boolean).join(" · ")}</span>
        </div>
      )}
    </>
  );
}
