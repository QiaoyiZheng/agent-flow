// Viewer panes: a pane that shows a file, a folder or a page instead of a terminal, here or on an SSH machine.
// Functions of Workspaces (workspaces.ts), which keeps the records and calls them.

import { AfError } from "./errors.ts";
import { type ShowRequest } from "@af/core";
import { type ViewRec } from "@af/core";
import { basename } from "node:path";
import { dirname } from "node:path";
import { existsSync } from "node:fs";
import { isUrl } from "./workspaces.ts";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { remoteStat } from "./remote-files.ts";
import { splitId } from "@af/core";
import { sq } from "./remote.ts";
import { statSync } from "node:fs";
import type { Workspaces } from "./workspaces.ts";

/** Show a file, directory, or URL: in an existing viewer pane, in a new split, or in a new tab, on the pane's machine. */
export async function show(w: Workspaces, req: ShowRequest, by: string): Promise<ViewRec> {
  // the target's machine: the pane it opens in, next to, or the workspace's (a remote agent's file shows in a pane
  // on that machine: the web UI reads it over SSH, and the pane's plain view in the Herdr TUI reads it there)
  const refs = [req.in, req.of ?? req.pane, req.tabIn].filter((x): x is string => !!x);
  const machine = req.machine ?? (refs[0] ? splitId(refs[0]).machine : "local");
  for (const ref of refs)
    if (splitId(ref).machine !== machine) throw new AfError("other_machine", `${ref} is not on ${machine}: a file shows in a pane on its own machine`);
  if (machine !== "local") return w.showRemote(req, machine, by);
  const target = req.target;
  if (!isUrl(target) && !existsSync(target)) throw new AfError("not_found", `${target} does not exist`);
  if (req.in) {
    w.pane(req.in);
    if (!w.views[req.in]) throw new AfError("not_a_viewer", `pane ${req.in} is not a viewer pane; use --split to open a new one next to it`);
    return w.register(req.in, target, by);
  }
  const cwd = isUrl(target) ? undefined : statSync(target).isDirectory() ? target : dirname(target);
  let paneId: string;
  if (req.tabIn) paneId = (await w.newTab(req.tabIn, cwd)).paneId;
  else {
    const base = req.of ?? req.pane;
    if (!base) throw new AfError("no_pane", "say where to show it: --in <viewer pane>, --of <pane> (split it), or --tab <workspace>");
    paneId = (await w.split(base, req.split ?? "right", { cwd })).paneId;
  }
  const rec = w.register(paneId, target, by);
  await w.opts.backend.runInPane(paneId, "exec af viewer");
  await w.opts.backend.renamePane(paneId, `≡ ${isUrl(target) ? target.replace(/^https?:\/\//, "").slice(0, 40) : basename(target)}`);
  await w.changed();
  return rec;
}

/** A file or folder on a remote machine, in a viewer pane there (see show). */
export async function showRemote(w: Workspaces, req: ShowRequest, machine: string, by: string): Promise<ViewRec> {
  const fs = w.remoteFiles(machine);
  // a web page: shown by the web UI; the pane there only says so
  const st = isUrl(req.target) ? { path: req.target, dir: false } : await remoteStat(fs.exec, req.target, fs.home);
  if (req.in) {
    w.pane(req.in);
    if (!w.views[req.in]) throw new AfError("not_a_viewer", `pane ${req.in} is not a viewer pane; use --split to open a new one next to it`);
    return w.register(req.in, st.path, by, machine);
  }
  const cwd = isUrl(st.path) ? undefined : st.dir ? st.path : dirname(st.path);
  let paneId: string;
  if (req.tabIn) paneId = (await w.newTab(req.tabIn, cwd)).paneId;
  else {
    const base = req.of ?? req.pane;
    if (!base) throw new AfError("no_pane", "say where to show it: in a viewer pane, next to a pane, or in a new tab");
    paneId = (await w.split(base, req.split ?? "right", { cwd })).paneId;
  }
  const rec = w.register(paneId, st.path, by, machine);
  const r = w.route(paneId);
  // its plain view for the Herdr TUI, drawn there (bash; without it the pane stays a shell)
  await w.remoteViewer(machine).catch(() => {});
  await r.backend.runInPane(r.raw, `command -v bash >/dev/null 2>&1 && AF_SOCK="$HOME/.agent-flow/af.sock" exec bash "$HOME/.agent-flow/bin/af-viewer" ${sq(st.path)}`);
  await r.backend.renamePane(r.raw, `≡ ${isUrl(st.path) ? st.path.replace(/^https?:\/\//, "").slice(0, 40) : basename(st.path)}`).catch(() => {});
  await w.changed(machine);
  return rec;
}

/** The viewer script (packages/cli/src/viewer.sh) at ~/.agent-flow/bin/af-viewer on a remote machine, once per run. */
export async function remoteViewer(w: Workspaces, machine: string) {
  if (w.viewerOn.has(machine)) return;
  const fs = w.remoteFiles(machine);
  const script = readFileSync(join(import.meta.dir, "../../cli/src/viewer.sh"));
  const r = await fs.exec(`mkdir -p "$HOME/.agent-flow/bin" && cat > "$HOME/.agent-flow/bin/af-viewer" && chmod 755 "$HOME/.agent-flow/bin/af-viewer"`, { stdin: new Uint8Array(script) });
  if (r.code !== 0) throw new Error(r.err);
  w.viewerOn.add(machine);
}
