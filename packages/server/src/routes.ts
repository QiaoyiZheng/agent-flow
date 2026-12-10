// Routes that features bring themselves. A feature (archive.ts) is one file: its class, and a function that returns
// its routes; the server adds them here (api.ts serve) and the handler looks a request up in this table before its
// own switch. A new feature needs no change in the handler.
//
// A route's key is "<METHOD> <path>" ("POST /archive/restore"). Its handler gets the request's body (POST: JSON,
// GET: the query) and who is calling, returns what goes back as JSON, and throws AfError for a failure.

import type { Who } from "./teams.ts";

export interface RouteCtx {
  body: any;
  /** The caller: a team's member or router, a session known by its pane, or the user. */
  who: Who;
  url: URL;
  req: Request;
}

export type RouteHandler = (ctx: RouteCtx) => unknown | Promise<unknown>;

export class Routes {
  private table = new Map<string, RouteHandler>();

  add(routes: Record<string, RouteHandler>) {
    for (const [key, handler] of Object.entries(routes)) {
      if (this.table.has(key)) throw new Error(`route ${key} is defined twice`);
      this.table.set(key, handler);
    }
    return this;
  }

  get(key: string) {
    return this.table.get(key);
  }

  keys() {
    return [...this.table.keys()];
  }
}

export const optional = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : String(v));
