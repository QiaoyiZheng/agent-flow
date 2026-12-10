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


// ---------------------------------------------------------------------------------------------
// option menus (questions, approvals) drawn by the agent in its terminal, rendered as buttons

export interface MenuOption {
  index: number;
  number?: number;
  label: string;
  description?: string;
  preview?: string;
  selected: boolean;
  freeText: boolean;
  checked?: boolean;
  action?: "primary" | "secondary";
  current?: boolean;
}
export interface AgentMenu {
  question: string[];
  code?: string[];
  options: MenuOption[];
  tabs?: { label: string; done: boolean; submit?: boolean; current?: boolean }[];
  review?: boolean;
  setting?: { label: string; value: string; levels?: string[]; note?: string };
  extraKeys?: { key: string; label: string }[];
  hint?: string;
  multiSelect: boolean;
}

/**
 * Read the menu on the agent's screen: every second while Herdr says it is blocked, and every 4 seconds
 * otherwise, because some dialogs are not recognized as blocked (a menu on screen means the agent waits).
 */
export interface AgentOverlay {
  lines: string[];
  hint?: string;
  enter: boolean;
  esc: boolean;
}

export function useMenu(pane: string, blocked: boolean) {
  const [menu, setMenu] = useState<AgentMenu | undefined>();
  const [overlay, setOverlay] = useState<AgentOverlay | undefined>();
  useEffect(() => {
    let alive = true;
    let last = "";
    const poll = () =>
      api<{ menu: AgentMenu | null; overlay: AgentOverlay | null }>("GET", "/pane/menu", { pane })
        .then((r) => {
          if (!alive) return;
          const key = JSON.stringify([r.menu, r.overlay]);
          if (key !== last) {
            last = key;
            setMenu(r.menu ?? undefined);
            setOverlay(r.overlay ?? undefined);
          }
        })
        .catch(() => {});
    void poll();
    const t = setInterval(poll, blocked ? 1000 : 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [pane, blocked]);
  return { menu, overlay };
}

export function MenuCard({ pane, menu, focused }: { pane: string; menu: AgentMenu; focused: boolean }) {
  const [hi, setHi] = useState(menu.options.find((o) => o.selected)?.index ?? 0);
  const [typing, setTyping] = useState<number>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused && typing === undefined) box.current?.focus();
  }, [focused, typing]);

  // a ←/→ setting (claude's effort), and a second way to confirm ("s to use this session only")
  const [setting, setSetting] = useState(menu.setting?.value);
  const [via, setVia] = useState<string | undefined>(undefined);
  const choose = (o: MenuOption, withText?: string) => {
    if (o.freeText && withText === undefined) {
      setTyping(o.index);
      return;
    }
    setBusy(true);
    setError(undefined);
    api("POST", "/pane/choose", { pane, index: o.index, label: o.label, text: withText, key: via, setting: setting !== menu.setting?.value ? setting : undefined })
      .catch((e) => setError(e.message))
      .finally(() => setBusy(false));
  };
  const cancel = () => api("POST", "/keys", { pane, keys: ["esc"] }).catch((e) => setError(e.message));
  const lines = menu.question;
  // claude's multi-select "Next"/"Submit" and its review page's "Submit answers"/"Cancel" are buttons under the list
  const answers = menu.options.filter((o) => !o.action);
  const actions = menu.options.filter((o) => o.action);
  const steps = menu.tabs && (menu.tabs.length > 2 || !menu.tabs.some((t) => t.submit)) ? menu.tabs : undefined;

  return (
    <div
      ref={box}
      className={`menu-card ${busy ? "busy" : ""}`}
      tabIndex={0}
      onKeyDown={(e) => {
        if (typing !== undefined) return;
        const n = Number(e.key);
        if (n >= 1 && n <= 9) {
          const o = menu.options.find((x) => (x.number ?? x.index + 1) === n);
          if (o) (e.preventDefault(), choose(o));
        } else if (e.key === "ArrowDown") (e.preventDefault(), setHi((h) => Math.min(menu.options.length - 1, h + 1)));
        else if (e.key === "ArrowUp") (e.preventDefault(), setHi((h) => Math.max(0, h - 1)));
        else if (e.key === "Enter") (e.preventDefault(), choose(menu.options[hi]!));
        else if (e.key === "Escape") (e.preventDefault(), cancel());
      }}
    >
      {steps ? (
        steps.length === 1 ? (
          <div className="menu-tab">{steps[0]!.label}</div>
        ) : (
          <div className="menu-steps">
            {steps.map((t, i) => (
              <span key={i} className={`menu-step ${t.done ? "done" : ""} ${t.current ? "cur" : ""}`}>
                {!t.submit && <span className="mark">{t.done ? "✓" : ""}</span>}
                {t.label}
              </span>
            ))}
          </div>
        )
      ) : (
        (menu.review || (menu.tabs?.[0] && !menu.tabs[0].submit)) && <div className="menu-tab">{menu.review ? "Review your answers" : menu.tabs![0]!.label}</div>
      )}
      {lines.length > 0 && (
        <div className="menu-question">
          {(menu.review ? lines.filter((l) => !/^Review your answers$/i.test(l)) : lines).map((l, i) => (
            <div key={i} className={menu.review && /^●/.test(l) ? "review-q" : menu.review && /^→/.test(l) ? "review-a" : menu.code?.includes(l) || /^\$ |^[a-z0-9_./-]+ .*[|&;]|^(npm|git|rm|ls|cd|bun|node|python3?|make|cargo|go) /i.test(l) ? "cmd" : ""}>
              {l}
            </div>
          ))}
        </div>
      )}
      <div className={`menu-body ${menu.options.some((o) => o.preview) ? "with-preview" : ""}`}>
      <div className="menu-options">
        {answers.map((o) =>
          typing === o.index ? (
            <form
              key={o.index}
              className="menu-option typing"
              onSubmit={(e) => {
                e.preventDefault();
                if (text.trim()) choose(o, text);
              }}
            >
              <span className="menu-num">{o.number ?? o.index + 1}</span>
              <input className="text" autoFocus placeholder={o.label} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), setTyping(undefined))} />
              <button className="btn primary" disabled={!text.trim() || busy}>
                Send
              </button>
            </form>
          ) : (
            <button key={o.index} className={`menu-option ${o.index === hi ? "hi" : ""}`} disabled={busy} onClick={() => choose(o)} onMouseEnter={() => setHi(o.index)}>
              <span className="menu-num">{o.number ?? o.index + 1}</span>
              {o.checked !== undefined && <span className={`menu-check ${o.checked ? "on" : ""}`}>{o.checked ? "✓" : ""}</span>}
              <span className="menu-label">
                <span>
                  {o.label}
                  {o.current && <span className="menu-current">current</span>}
                </span>
                {o.description && <span className="menu-desc">{o.description}</span>}
              </span>
              {o.freeText && <span className="menu-type">type…</span>}
            </button>
          ),
        )}
      </div>
      {menu.options.some((o) => o.preview) && (
        <pre className="menu-preview">{menu.options[hi]?.preview ?? "(no preview for this option)"}</pre>
      )}
      </div>
      {(menu.setting || menu.extraKeys?.length) && (
        <div className="menu-extras">
          {menu.setting && (
            <div className="menu-setting">
              <span className="ms-label">{menu.setting.label[0]!.toUpperCase() + menu.setting.label.slice(1)}</span>
              {menu.setting.levels ? (
                <span className="seg">
                  {menu.setting.levels.map((l) => (
                    <button key={l} className={l.toLowerCase() === setting?.toLowerCase() ? "on" : ""} onClick={() => setSetting(l)} disabled={busy}>
                      {l}
                    </button>
                  ))}
                </span>
              ) : (
                <span className="ms-value">{menu.setting.value}</span>
              )}
            </div>
          )}
          {menu.setting?.note && setting === menu.setting.value && <div className="menu-desc">{menu.setting.note}</div>}
          {menu.extraKeys?.length ? (
            <div className="menu-setting">
              <span className="ms-label">Apply</span>
              <span className="seg">
                <button className={!via ? "on" : ""} onClick={() => setVia(undefined)} disabled={busy} title="Enter">
                  {(menu.hint?.match(/Enter to ([^·]+)/i)?.[1] ?? "as chosen").trim()}
                </button>
                {menu.extraKeys.map((k) => (
                  <button key={k.key} className={via === k.key ? "on" : ""} onClick={() => setVia(k.key)} disabled={busy} title={`the "${k.key}" key`}>
                    {k.label}
                  </button>
                ))}
              </span>
            </div>
          ) : null}
        </div>
      )}
      {actions.length > 0 && (
        <div className="menu-actions">
          {actions.map((o) => (
            <button key={o.index} className={`btn ${o.action === "primary" ? "primary" : ""} ${o.index === hi ? "hi" : ""}`} disabled={busy} onClick={() => choose(o)} onMouseEnter={() => setHi(o.index)}>
              {o.label === "Next" ? "Next →" : o.label}
            </button>
          ))}
        </div>
      )}
      <div className="menu-foot">
        <span>
          {menu.review
            ? "Check your answers, then submit"
            : menu.multiSelect
              ? `Click options to tick them, then ${actions[0]?.label === "Next" ? "Next" : "Submit"}`
              : "Click, or press 1–9 · ↑/↓ and Enter"}
        </span>
        <span className="spacer" />
        {error && <span className="menu-err">{error}</span>}
        {!actions.some((o) => /^cancel$/i.test(o.label)) && (
          <button className="c-more" onClick={cancel} title="Esc">
            Cancel (Esc)
          </button>
        )}
      </div>
    </div>
  );
}

export const URL_RE = /(https?:\/\/[^\s)>\]]+)/g;

/** A notice or panel the agent shows instead of its input box, with the keys it asks for. */
export function OverlayCard({ pane, overlay, onTerminal }: { pane: string; overlay: AgentOverlay; onTerminal: () => void }) {
  const [busy, setBusy] = useState(false);
  const press = (key: string) => {
    setBusy(true);
    api("POST", "/keys", { pane, keys: [key] })
      .catch(failed("Could not send the key"))
      .finally(() => setBusy(false));
  };
  // gemini asking for an API key: it was started in a terminal opened before the gateway settings existed
  if (overlay.lines.some((l) => /Enter Gemini API Key/i.test(l)))
    return (
      <div className="menu-card overlay-card">
        <div className="menu-tab">Gemini started without its gateway settings</div>
        <div className="overlay-text">
          <div>This Gemini is asking for an API key because the terminal it runs in was opened before the gateway was set up, so ~/.gemini/gateway.env (the key and the gateway address) was never loaded there.</div>
          <div>&nbsp;</div>
          <div>Restart it here with the settings loaded (same arguments), or start Gemini in a new tab.</div>
        </div>
        <div className="menu-foot">
          <button
            className="btn primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              api("POST", "/pane/gemini-relaunch", { pane })
                .catch(failed("Could not restart Gemini"))
                .finally(() => setBusy(false));
            }}
          >
            {busy ? "Restarting…" : "Restart Gemini with the gateway"}
          </button>
          <button className="c-more" onClick={onTerminal}>
            show terminal
          </button>
        </div>
      </div>
    );
  return (
    <div className="menu-card overlay-card">
      <div className="menu-tab">The agent is showing this in its terminal</div>
      <div className="overlay-text">
        {overlay.lines.map((l, i) => (
          <div key={i}>
            {l
              ? l.split(URL_RE).map((part, k) =>
                  URL_RE.test(part) ? (
                    <a key={k} href={part} target="_blank" rel="noopener noreferrer">
                      {part}
                    </a>
                  ) : (
                    <span key={k}>{part}</span>
                  ),
                )
              : "\u00a0"}
          </div>
        ))}
      </div>
      <div className="menu-foot">
        {overlay.enter && (
          <button className="btn primary" disabled={busy} onClick={() => press("enter")}>
            Continue (Enter)
          </button>
        )}
        {overlay.esc && (
          <button className="btn" disabled={busy} onClick={() => press("esc")}>
            Esc
          </button>
        )}
        <button className="c-more" onClick={onTerminal}>
          show terminal
        </button>
        <span className="spacer" />
        {overlay.hint && <span>{overlay.hint}</span>}
      </div>
    </div>
  );
}

