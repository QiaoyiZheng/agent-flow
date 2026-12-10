import { basename } from "node:path";
import type { ChatSource, HPane } from "@af/core";

/** Options of each agent that take a value (the next argument), or several (the arguments up to the next option). */
const OPTS: Record<string, { value: string[]; many?: string[]; drop: string[] }> = {
  claude: {
    value: ["--settings", "--permission-mode", "--model", "--append-system-prompt", "--append-system-prompt-file", "--system-prompt", "--system-prompt-file", "--effort", "--fallback-model", "--agent", "--agents", "--setting-sources", "--output-format", "--input-format", "--name", "-n", "--debug-file", "--max-budget-usd", "--json-schema", "--plugin-dir", "--session-id", "--resume", "-r", "--from-pr"],
    many: ["--add-dir", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--mcp-config", "--betas", "--tools", "--file"],
    // a new or another conversation, or a one-shot run
    drop: ["--session-id", "--resume", "-r", "--continue", "-c", "--fork-session", "--from-pr", "--print", "-p"],
  },
  codex: {
    value: ["-c", "--config", "-m", "--model", "-s", "--sandbox", "-a", "--ask-for-approval", "-p", "--profile", "-C", "--cd", "--add-dir", "--enable", "--disable", "--local-provider", "--remote", "--remote-auth-token-env"],
    many: ["-i", "--image"],
    drop: ["-i", "--image", "--last", "--all"],
  },
  omp: {
    value: ["--model", "--provider", "--profile", "--session-dir", "--append-system-prompt", "--system-prompt", "--resume", "-r", "--export", "--max-time"],
    drop: ["--resume", "-r", "--continue", "-c", "--no-session", "--export", "--from-claude", "--from-codex", "--print", "-p"],
  },
  gemini: {
    value: ["-m", "--model", "--approval-mode", "--include-directories", "-e", "--extensions", "--allowed-tools", "--allowed-mcp-server-names", "--output-format", "-i", "--prompt-interactive", "-p", "--prompt", "-r", "--resume", "--session-id", "--session-file"],
    // -i: the first message (a team's protocol): the conversation has it already
    drop: ["-i", "--prompt-interactive", "-p", "--prompt", "-r", "--resume", "--session-id", "--session-file", "--list-sessions"],
  },
};

/** The options in `args` worth keeping on a resume: no positional arguments (a first message, a subcommand). */
export function keptOptions(agent: string, args: string[]): string[] {
  const o = OPTS[agent];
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

/** Options naming a file that must exist for the agent to start (agent-flow's hook settings, a protocol file). */
const FILE_OPTS: Record<string, string[]> = { claude: ["--settings", "--append-system-prompt-file"], omp: ["--append-system-prompt"] };

/**
 * Leave out options whose file is gone (`exists` says), so the agent still starts: after a reboot, files under /tmp
 * (agent-flow's own when its home is there) are gone. Returns the arguments and the files left out.
 */
export function dropMissingFiles(agent: string, args: string[], exists: (path: string) => boolean): { args: string[]; dropped: string[] } {
  const opts = new Set(FILE_OPTS[agent] ?? []);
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
export function resumeArgs(agent: string, args: string[], session: { id?: string; path?: string }): string[] | undefined {
  const keep = keptOptions(agent, args);
  switch (agent) {
    case "claude":
      return session.id ? [...keep, "--resume", session.id] : undefined;
    case "codex":
      return session.id ? ["resume", ...keep, session.id] : undefined;
    case "omp":
      return session.path ? [...keep, `--resume=${session.path}`] : undefined;
    case "gemini":
      return session.id ? [...keep, "--resume", session.id] : undefined;
  }
  return undefined;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** The conversation's id or file, from its transcript and what Herdr reports. gemini's id is in its file's first line. */
export function sessionOf(agent: string, source: ChatSource | undefined, herdr: HPane["session"], geminiHead?: string): { id?: string; path?: string } | undefined {
  const fileId = source ? basename(source.path).match(new RegExp(`(${UUID.source})\\.jsonl$`, "i"))?.[1] : undefined;
  switch (agent) {
    case "claude":
      return fileId ? { id: fileId, path: source!.path } : undefined;
    case "codex": {
      // the file shown first: codex 0.172 runs all its TUIs' conversations in one background service, and Herdr's
      // hook reports each of them (auto-review's too) as the pane that started that service
      const id = fileId ?? (herdr?.kind === "id" && UUID.test(herdr.value) ? herdr.value : undefined);
      return id ? { id, path: source?.path } : undefined;
    }
    case "omp": {
      const path = source?.path ?? (herdr?.kind === "path" ? herdr.value : undefined);
      return path ? { path } : undefined;
    }
    case "gemini": {
      let id = herdr?.kind === "id" && UUID.test(herdr.value) ? herdr.value : undefined;
      if (!id && geminiHead)
        try {
          const v = JSON.parse(geminiHead.split("\n")[0]!)?.sessionId;
          if (typeof v === "string" && UUID.test(v)) id = v;
        } catch {}
      return id ? { id, path: source?.path } : undefined;
    }
  }
  return undefined;
}

/** The pane's process that is the agent itself (Herdr lists the pane's foreground processes). */
export function agentProcess(agent: string, procs: { pid: number; argv: string[] }[]) {
  const is = (p: { argv: string[] }) => {
    const b = basename(p.argv[0] ?? "");
    if (agent === "claude") return b.startsWith("claude");
    if (agent === "codex") return b === "codex";
    return p.argv.slice(0, 3).some((a) => basename(a).startsWith(agent));
  };
  return procs.find(is);
}
