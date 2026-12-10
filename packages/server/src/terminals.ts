// Bridges browser terminals to the terminal backend: one stream per open terminal (TerminalBackend.openTerminal),
// frames out, input/resize/scroll in.

import type { ClientPush, ServerPush } from "@af/core";
import type { TerminalSink, TerminalStream } from "./herdr.ts";

type Open = (paneId: string, mode: "control" | "observe", cols: number, rows: number, sink: TerminalSink) => TerminalStream;

type Session = { stream: TerminalStream; paneId: string };

export class TerminalBridge {
  private sessions = new Map<string, Session>();

  constructor(
    private openStream: Open,
    private send: (msg: ServerPush) => void,
    /** A stream that ended on its own with an error message (not closed by the UI). */
    private onError: (paneId: string, reason: string) => void = () => {},
    /** The user pressed keys in this pane's terminal (agent-flow then waits before typing into it). */
    private onInput: (paneId: string) => void = () => {},
  ) {}

  handle(msg: ClientPush) {
    switch (msg.type) {
      case "term.open":
        return this.open(msg.id, msg.paneId, msg.mode, msg.cols, msg.rows);
      case "term.input": {
        const s = this.sessions.get(msg.id);
        if (s) this.onInput(s.paneId);
        return s?.stream.input(msg.text);
      }
      case "term.resize":
        return this.sessions.get(msg.id)?.stream.resize(msg.cols, msg.rows);
      case "term.scroll":
        return this.sessions.get(msg.id)?.stream.scroll(msg.direction, msg.lines);
      case "term.close":
        return this.close(msg.id);
    }
  }

  private open(id: string, paneId: string, mode: "control" | "observe", cols: number, rows: number) {
    this.close(id);
    let session: Session | undefined;
    const mine = () => !session || this.sessions.get(id) === session;
    try {
      const stream = this.openStream(paneId, mode, cols, rows, {
        frame: (f) => mine() && this.send({ type: "term.frame", id, ...f }),
        closed: (reason, error) => {
          if (!mine()) return;
          this.sessions.delete(id);
          this.send({ type: "term.closed", id, reason });
          if (error && reason) this.onError(paneId, reason);
        },
      });
      session = { stream, paneId };
      this.sessions.set(id, session);
    } catch (e) {
      this.send({ type: "term.closed", id, reason: (e as Error).message });
    }
  }

  close(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    s.stream.close();
  }

  closeAll() {
    for (const id of [...this.sessions.keys()]) this.close(id);
  }
}
