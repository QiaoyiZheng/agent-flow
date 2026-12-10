// Agents' own hooks: an agent tells agent-flow what it does, instead of agent-flow reading it off its screen.
// claude (started by agent-flow with --settings <home>/claude-settings.json) runs a hook command at these events;
// the command posts the hook's JSON (stdin) here with curl, a few milliseconds:
//   SessionStart       which conversation file it writes (also after /clear or a resume)
//   UserPromptSubmit   a turn began            -> working
//   Stop               the turn ended          -> done
//   Notification       it needs a permission   -> blocked   (its other notices, like "waiting for your input", are not states)
// The terminal backend takes the state when it tells states itself (afd: afd-backend.ts reportAgentState; Herdr has
// its own detection). A hook that does not come (the server was down, an interrupted turn) costs nothing: the screen
// is still read.

import type { RouteHandler } from "./routes.ts";
import type { Workspaces } from "./workspaces.ts";

export type HookState = "working" | "done" | "blocked";

/** The state a claude hook event stands for, if any. */
export function claudeHookState(event: unknown, message?: unknown): HookState | undefined {
  if (event === "UserPromptSubmit") return "working";
  if (event === "Stop") return "done";
  if (event === "Notification" && /permission|approv/i.test(String(message ?? ""))) return "blocked";
  return undefined;
}

/** The hook command for claude's settings: the hook's JSON goes to the server as it is; never fails, never waits long. */
export function claudeHookCommand(sock: string) {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `curl -s -m 5 --unix-socket ${q(sock)} -X POST "http://af/hook/claude?pane=\${AF_PANE_ID:-\${HERDR_PANE_ID:-}}" -H 'content-type: application/json' --data-binary @- >/dev/null 2>&1; true`;
}

export const CLAUDE_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "Notification"] as const;

export function hookRoutes(w: Workspaces): Record<string, RouteHandler> {
  /** The last hook events that came in, for looking into "its status is wrong" (GET /hook/recent). */
  const recent: { at: string; pane: string; event: string; state?: HookState }[] = [];
  return {
    "GET /hook/recent": () => ({ recent }),
    "POST /hook/claude": async ({ body, url }) => {
      const pane = url.searchParams.get("pane") ?? "";
      if (!pane || !w.model.panes.some((p) => p.id === pane)) return { ok: true };
      if (body.hook_event_name === "SessionStart" && body.session_id) w.rememberSession(pane, String(body.session_id), body.transcript_path ? String(body.transcript_path) : undefined, "claude");
      const state = claudeHookState(body.hook_event_name, body.message);
      recent.push({ at: new Date().toISOString(), pane, event: String(body.hook_event_name ?? ""), state });
      if (recent.length > 50) recent.shift();
      if (state) {
        const r = w.route(pane);
        if (r.backend.reportAgentState) {
          r.backend.reportAgentState(r.raw, "claude", state);
          void w.refresh();
        }
      }
      return { ok: true };
    },
  };
}
