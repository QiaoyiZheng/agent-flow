// One adapter per agent kind: everything agent-flow knows about a CLI agent (how it is started, resumed, driven by
// keys, and read off its screen) lives in that agent's file under agents-kit/. The rest of the server asks the
// registry (agents-kit/index.ts) and has no per-agent branches. A new agent is one new file plus one line in the
// registry.

import type { AgentKind, ChatOp, ChatSource, CommandItem } from "@af/core";
import type { ForkPlan } from "../fork.ts";
import type { CodexFork } from "../transcripts/codex-fork.ts";
import type { TranscriptFS } from "../transcripts/files.ts";
import type { Locate } from "../transcripts/resolve.ts";
import type { ParseCtx } from "../transcripts/parse/common.ts";

/** The protocol an agent is started with: a team member (mode 2) or a router. */
export type Role = "member" | "router";

export interface AgentConfig {
  /** Extra flags per kind, appended after the injection flags. From ~/.agent-flow/config.json. */
  args: Partial<Record<AgentKind, string[]>>;
  /** Settings file with agent-flow's SessionStart hook, passed to claude with --settings. */
  claudeSettings?: string;
}

export type ControlAction = "interrupt" | "rewind" | "clear" | "exit";
export const CONTROL_ACTIONS: readonly ControlAction[] = ["interrupt", "rewind", "clear", "exit"];

/**
 * What to do for an action: keys to press (with a pause between groups), a command to type, or clear the agent's
 * own input box: Ctrl+C, but only when the box has text. On an empty box Ctrl+C arms "press again to quit" (claude,
 * codex), so a later Ctrl+C would quit the agent.
 */
export type ControlStep = { keys: string[] } | { text: string } | { wait: number } | { clearBox: true };

/** A conversation: by id (claude, codex, gemini) or by file (omp). */
export interface SessionRef {
  id?: string;
  path?: string;
}

/** What the terminal backend reports about the agent's session, if anything. */
export type ReportedSession = { kind: "path" | "id"; value: string } | undefined;

export interface AgentAdapter {
  kind: AgentKind;
  /** The command that starts it, when it is not its kind's name (antigravity: "agy"). */
  bin?: string;

  // ---- starting
  /** Flags the user gets by default (config.json `args` overrides them). */
  defaultArgs?: string[];
  /** A session id to start it with, when the agent takes one (its transcript is then found by it). */
  newSessionId?(): string;
  /** Flags for a plain session with no protocol (af task, a split). `extra`: the user's flags for this kind. */
  plainArgs(extra: string[], config: AgentConfig, session?: string): string[];
  /**
   * Flags that start it with a protocol injected. Never the protocol text itself: the command is typed into a
   * shell, and macOS caps a typed line at 1024 bytes. `profile`: a profile already written where the agent runs.
   */
  protocolArgs(role: Role, protocolFile: string, extra: string[], config: AgentConfig, session?: string, profile?: string): string[];

  /**
   * How a team protocol reaches it: "flags" (protocolArgs; the default), or "first-message": it has no way to add
   * to its system prompt without side effects, so the protocol is typed as its first message and it starts plain.
   */
  protocolVia?: "flags" | "first-message";
  /**
   * A file the protocol needs on a machine other than this one (codex's profile), under that machine's home; its
   * `name` is passed to protocolArgs as `profile`.
   */
  remoteProfile?(role: Role, protocolText: string): { name: string; path: string; content: string };
  /** The arguments for a new conversation with the options it had (`kept`); default: `kept` as they are. */
  freshArgs?(kept: string[], opts: { session?: string; claudeSettings?: string }): string[];

  // ---- resuming
  /**
   * Its command-line options: those that take a value (the next argument) or several, those dropped on a resume
   * (they name another conversation or a one-shot run), and those naming a file that must exist for it to start.
   */
  options: { value: string[]; many?: string[]; drop: string[]; files?: string[] };
  /** The arguments that start it again on a conversation, given the options kept; undefined when it cannot be told. */
  resumeArgs(kept: string[], session: SessionRef): string[] | undefined;
  /** The conversation, from its transcript (`fileId`: a uuid in the file's name), what the backend reports, and the file's head. */
  sessionOf(known: { source?: ChatSource; fileId?: string; reported: ReportedSession; head?: string }): SessionRef | undefined;
  /** Whether a process (its argv) is this agent itself. */
  isProcess(argv: string[]): boolean;

  // ---- driving it
  controls: Record<ControlAction, ControlStep[]>;
  /** Keys that clear its input box when it has text (default Ctrl+C); perLine: pressed again while text is left. */
  clearBox?: { keys: string[]; perLine?: boolean };
  /**
   * Getting a message into a running turn: after typing it and Enter, wait for `waiting` on screen, then press
   * `keys` (none: the agent holds it). Absent: Enter alone sends it now.
   */
  steerNow?: { waiting: RegExp; keys: string[] };
  /** What its rewind picker needs from the user next. */
  rewindHint: string;

  /** After a message is typed and sent, its text can stay in the box unsent: looked at again and submitted. */
  submitCheck?: boolean;
  /** It runs background tasks past the end of a turn (looked for in its tasks folder: background.ts). */
  backgroundTasks?: boolean;
  /** It can schedule work for later (crons, wake-ups, found in its transcript): not stopped while one is pending. */
  schedules?: boolean;

  /** Esc before it replied takes the message back into its own box: agent-flow then moves it into the UI's box. */
  takesBackOnEsc?: boolean;
  /** Flags that add agent-flow's hooks to a session started on this machine (a fork), beyond its conversation's. */
  hookArgs?(config: AgentConfig): string[];

  // ---- its conversation
  /** Under a home folder, where it keeps its conversations (".claude/"): tells whose file a path is. */
  homeMarker: string;
  /**
   * Find the conversation a pane of this agent shows: from its running process, what agent-flow or the backend was
   * told, and guesses (its folder, its title, its screen). Absent: what the backend reports for it (a transcript path).
   */
  locate?: Locate;
  /** Whether a file is a conversation of its own that can be shown (default: it exists). */
  validTranscript?(fs: TranscriptFS, path: string): Promise<boolean>;
  /** sessionOf needs the head of the transcript file (its id is written there, not in the file's name). */
  sessionInHead?: boolean;
  /** Its screen's questions carry less than its transcript does (option previews): the menu is filled in from it. */
  menuFromTranscript?: boolean;
  /**
   * Fork a conversation (all of it, or up to the byte `before`, where a user message starts): make the new
   * conversation if the agent needs a file, and say how to start the agent on it.
   */
  fork(ctx: { fs: TranscriptFS; source: ChatSource; before?: number; newId: string; extra: string[]; codexFork?: CodexFork }): Promise<ForkPlan>;
  /** What it offers after "/" (or its own prefix): its built-in commands and the skills this session loaded. */
  slashCommands(ctx: { fs: TranscriptFS; cwd: string; transcript?: string }): Promise<CommandItem[]>;
  /** One line of its transcript file → chat operations. Unknown lines give none; never throws on a bad line. */
  parse(line: any, ctx: ParseCtx): ChatOp[];

  // ---- reading its screen
  /**
   * Whether it works on a turn now, from the bottom rows of its screen (text) and its terminal title. Used where the
   * terminal backend does not tell an agent's state itself (afd).
   */
  working?(lines: string[], title: string | undefined): boolean;
  /**
   * What is typed in its own input box, from its screen's lines with colour codes: "" when empty, undefined when
   * the box is not on screen (a picker or a dialog is).
   */
  inputText(rawLines: string[]): string | undefined;
}
