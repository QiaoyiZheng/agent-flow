// A live view of one pane's terminal. Two kinds of stream:
//   raw (afd)     a snapshot of the screen with its history, then the pane's own output: xterm keeps the scrollback and
//                 the wheel scrolls it here
//   drawn (Herdr) the backend renders the screen and streams differences, so xterm keeps no scrollback and the wheel
//                 asks the backend to scroll (see spikes/s1-terminal/RESULT.md)

import { useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { onReconnect, onTerm, send } from "./store";

const THEME = {
  background: "#0b0c0e",
  foreground: "#e6e7ea",
  cursor: "#e6e7ea",
  cursorAccent: "#0b0c0e",
  selectionBackground: "rgba(124, 131, 247, 0.3)",
  black: "#1b1d22",
  red: "#e06c6c",
  green: "#4fb486",
  yellow: "#e0a947",
  blue: "#5e9cf2",
  magenta: "#b49af0",
  cyan: "#5fb3c4",
  white: "#c9cbd1",
  brightBlack: "#5d616b",
  brightRed: "#ef8a8a",
  brightGreen: "#74c9a2",
  brightYellow: "#ecc173",
  brightBlue: "#86b6f6",
  brightMagenta: "#c9b5f5",
  brightCyan: "#86c8d5",
  brightWhite: "#f2f3f5",
};

let seq = 0;

/**
 * Answers a terminal gives by itself to a program's questions (cursor position, device attributes, colours, modes).
 * On a raw stream the daemon's own emulator answers them; this one's must not be sent too.
 */
const AUTO_REPLY = /^(?:\x1b\[[?>]?[\d;]*c|\x1b\[\d+;\d+R|\x1b\[\??[\d;]*n|\x1b\[\??[\d;]*\$y|\x1b\[\?[\d;]*u|\x1b\]\d+;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[\s\S]*\x1b\\)+$/;

/**
 * `strip`: show only `viewHeight` px of a terminal that is really `fullHeight` px tall, following the last
 * row that has content (where inline TUIs such as claude draw their input box). The PTY keeps its full
 * size, so the Herdr TUI and the agent see no change.
 */
export function Terminal({
  paneId,
  mode = "control",
  autoFocus = false,
  strip,
}: {
  paneId: string;
  mode?: "control" | "observe";
  autoFocus?: boolean;
  strip?: { fullHeight: number; viewHeight: number };
}) {
  const host = useRef<HTMLDivElement>(null);
  const stripRef = useRef(strip);
  stripRef.current = strip;
  const follow = useRef<() => void>(() => {});
  const termRef = useRef<XTerm | undefined>(undefined);
  const [status, setStatus] = useState<"connecting" | "live" | "reconnecting">("connecting");

  useEffect(() => {
    const el = host.current!;
    const id = `t${++seq}`;
    const term = new XTerm({
      fontFamily: '"JetBrains Mono Variable", "SF Mono", Menlo, monospace',
      fontSize: 12.5,
      lineHeight: 1.15,
      scrollback: 0,
      theme: THEME,
      cursorBlink: false,
      allowProposedApi: true,
      disableStdin: mode === "observe",
      macOptionIsMeta: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();

    let raw = false;
    const off = onTerm(id, (m) => {
      if (m.type === "term.frame") {
        setStatus("live");
        if (m.raw && m.full) {
          // a raw stream starts (or starts again) with everything so far
          raw = true;
          term.reset();
          term.options.scrollback = 5000;
        }
        // someone else sizes this terminal (a watcher, or another page that typed last): show it at its size
        if (m.raw && mode === "observe" && (m.width !== term.cols || m.height !== term.rows)) term.resize(m.width, m.height);
        const bin = atob(m.bytes);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        term.write(bytes, () => follow.current());
      } else {
        // the stream ended (server restart, SSH hiccup): open it again while this view exists
        setStatus("reconnecting");
        clearTimeout(retry);
        retry = setTimeout(open, 2000);
      }
    });
    let retry: ReturnType<typeof setTimeout> | undefined;
    const open = () => send({ type: "term.open", id, paneId, mode, cols: term.cols, rows: term.rows });
    open();
    // the server restarted: it never said the stream ended, so open it again when the connection is back
    // (reset first: the new stream starts with a whole screen, and the old one could leave rows behind)
    const offReconnect = onReconnect(() => (setStatus("reconnecting"), clearTimeout(retry), term.reset(), open()));
    termRef.current = term;
    follow.current = () => {
      const st = stripRef.current;
      if (!st) {
        el.style.transform = "";
        return;
      }
      const buf = term.buffer.active;
      let last = term.rows - 1;
      while (last > 0 && !buf.getLine(buf.viewportY + last)?.translateToString(true).trim()) last--;
      const cell = el.clientHeight / term.rows;
      const offset = Math.max(0, Math.min(st.fullHeight - st.viewHeight, (last + 1) * cell + 10 - st.viewHeight));
      el.style.transform = `translateY(${-offset}px)`;
    };
    if (autoFocus && mode === "control") term.focus();

    const input = term.onData((text) => {
      if (raw && AUTO_REPLY.test(text)) return;
      send({ type: "term.input", id, text });
    });
    // keys go to the agent as typed (Esc, Ctrl+C, Ctrl+D…), except Ctrl/Cmd+C with text selected: that copies
    term.attachCustomKeyEventHandler((e) => {
      if (e.type === "keydown" && (e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "C") && term.hasSelection()) {
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
        term.clearSelection();
        return false;
      }
      return true;
    });
    // With scrollback 0, xterm would turn wheel events into Up/Down arrow keys and type them into the agent
    // (recalling old prompts). Herdr owns the history, so the wheel goes to Herdr instead.
    // (a raw stream has its history here: xterm scrolls it itself)
    term.attachCustomWheelEventHandler(() => raw && !stripRef.current);
    let wheelAcc = 0;
    const onWheel = (e: WheelEvent) => {
      if (stripRef.current || raw) return; // in a strip the wheel scrolls the rendered view instead
      e.preventDefault();
      wheelAcc += e.deltaY;
      const lines = Math.trunc(wheelAcc / 16);
      if (!lines) return;
      wheelAcc -= lines * 16;
      send({ type: "term.scroll", id, direction: lines < 0 ? "up" : "down", lines: Math.abs(lines) });
    };
    el.addEventListener("wheel", onWheel, { passive: false });

    let last = `${term.cols}x${term.rows}`;
    const ro = new ResizeObserver(() => {
      if (!el.offsetWidth || !el.offsetHeight) return;
      fit.fit();
      const now = `${term.cols}x${term.rows}`;
      if (now !== last) {
        last = now;
        send({ type: "term.resize", id, cols: term.cols, rows: term.rows });
      }
    });
    ro.observe(el);

    return () => {
      clearTimeout(retry);
      offReconnect();
      ro.disconnect();
      el.removeEventListener("wheel", onWheel);
      input.dispose();
      off();
      send({ type: "term.close", id });
      term.dispose();
      termRef.current = undefined;
    };
  }, [paneId, mode]);

  useEffect(() => {
    if (autoFocus && mode === "control") termRef.current?.focus();
  }, [autoFocus, mode]);
  useEffect(() => follow.current(), [strip?.fullHeight, strip?.viewHeight]);

  if (strip)
    return (
      <div className="term strip" style={{ height: strip.viewHeight }} onMouseDown={() => termRef.current?.focus()}>
        <div ref={host} style={{ height: strip.fullHeight, willChange: "transform" }} />
        {status !== "live" && <div className="term-overlay">{status === "connecting" ? "connecting…" : "reconnecting…"}</div>}
      </div>
    );
  return (
    <div className="term">
      <div ref={host} style={{ height: "100%" }} />
      {status !== "live" && <div className="term-overlay">{status === "connecting" ? "connecting…" : "reconnecting…"}</div>}
    </div>
  );
}
