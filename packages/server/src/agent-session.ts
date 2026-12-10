import { basename } from "node:path";
import type { ChatSource, HPane } from "@af/core";
import { type SessionRef, adapterOf } from "./agents-kit/index.ts";
import { UUID } from "./agents-kit/screen.ts";

/** The options in `args` worth keeping on a resume: no positional arguments (a first message, a subcommand). */
export function keptOptions(agent: string, args: string[]): string[] {
  const o = adapterOf(agent)?.options;
  if (!o) return [];
  const value = new Set(o.value);
  const many = new Set(o.many ?? []);
  const drop = new Set(o.drop);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break; // what follows is a message
    if (!a.startsWith("-") || a === "-") continue;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    const vals: string[] = [];
    // a value never starts with "-": `claude --resume --settings x` is --resume without one (it picks from a list)
    if (eq < 0 && many.has(name)) while (i + 1 < args.length && !args[i + 1]!.startsWith("-")) vals.push(args[++i]!);
    else if (eq < 0 && value.has(name) && i + 1 < args.length && !args[i + 1]!.startsWith("-")) vals.push(args[++i]!);
    if (!drop.has(name)) out.push(a, ...vals);
  }
  return out;
}

/**
 * The agent's own arguments in its process's argv: after the agent itself, which may run through an interpreter
 * (`bun …/omp …`, `node --import=… …/gemini.js …`). It is started again by its name, as a shell finds it (the user's
 * shell functions and settings apply again, like a gemini gateway), so the interpreter's part is left out.
 */
export function agentArgs(agent: string, argv: string[]): string[] {
  const i = argv.findIndex((a) => basename(a).startsWith(agent));
  return argv.slice(i < 0 ? 1 : i + 1);
}

/**
 * Leave out options whose file is gone (`exists` says), so the agent still starts: after a reboot, files under /tmp
 * (agent-flow's own when its home is there) are gone. Returns the arguments and the files left out.
 */
export function dropMissingFiles(agent: string, args: string[], exists: (path: string) => boolean): { args: string[]; dropped: string[] } {
  const opts = new Set(adapterOf(agent)?.options.files ?? []);
  const out: string[] = [];
  const dropped: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.indexOf("=");
    const name = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    if (!opts.has(name)) {
      out.push(a);
      continue;
    }
    const file = eq > 0 && a.startsWith("--") ? a.slice(eq + 1) : args[i + 1];
    const takesNext = !(eq > 0 && a.startsWith("--"));
    if (file && !file.startsWith("-") && !exists(file)) {
      dropped.push(file);
      if (takesNext) i++;
      continue;
    }
    out.push(a);
    if (takesNext && file !== undefined) out.push(args[++i]!);
  }
  return { args: out, dropped };
}

/** The arguments that start `agent` again on its conversation; undefined when the conversation is not known. */
export function resumeArgs(agent: string, args: string[], session: SessionRef): string[] | undefined {
  return adapterOf(agent)?.resumeArgs(keptOptions(agent, args), session);
}

/** The conversation's id or file, from its transcript and what the terminal backend reports (each adapter's sessionOf). */
export function sessionOf(agent: string, source: ChatSource | undefined, herdr: HPane["session"], head?: string): SessionRef | undefined {
  const fileId = source ? basename(source.path).match(new RegExp(`(${UUID.source})\\.jsonl$`, "i"))?.[1] : undefined;
  return adapterOf(agent)?.sessionOf({ source, fileId, reported: herdr, head });
}

/** The pane's process that is the agent itself (the backend lists the pane's foreground processes). */
export function agentProcess(agent: string, procs: { pid: number; argv: string[] }[]) {
  const a = adapterOf(agent);
  return procs.find((p) => (a ? a.isProcess(p.argv) : p.argv.slice(0, 3).some((x) => basename(x).startsWith(agent))));
}
