// Controls for an agent from the UI: stop its turn, rewind, clear the input, exit. Each agent binds these to
// different keys; the table says what each one does (checked live on claude 2.1.317, codex 0.162.1, omp 18.2.3,
// gemini 0.66.0).
//
//                 claude                     codex                          omp                          gemini
//   interrupt     Esc                        Esc                            Esc                          Esc
//   rewind        Esc Esc → its picker       Esc Esc → its transcript       /rewind → its picker         /rewind → its picker
//                 (pick a message, then      ("Browsing", Enter reverts     (Enter rewinds to the        (pick a message, then
//                 Restore conversation)      to the highlighted message)    highlighted message)         Rewind conversation)
//   clear input   Ctrl+C                     Ctrl+C                         Ctrl+C                       Ctrl+E Ctrl+U per line
//   exit          Ctrl+C Ctrl+C              Ctrl+D (empty input)           Ctrl+D (empty input)         Ctrl+C Ctrl+C (empty input)
//
// claude's Esc before it replied takes the message back (out of its conversation, into its box): the server then
// moves it into the UI's box and hides it in the view (rewind.ts takeBack).
//
// Esc on an empty input is how claude and codex start their rewind pickers, so a second Esc right after an
// interrupt can open one: "interrupt" sends one Esc only. "exit" first clears the input (Ctrl+C): codex and omp
// exit on Ctrl+D only from an empty input, and claude exits on a second Ctrl+C.
//
// gemini: Ctrl+C clears typed text only while it is idle; during a turn it stops the turn (and on an empty box it
// arms "Press Ctrl+C again to exit."), so its box is cleared with Ctrl+E (end of line) Ctrl+U (delete to the start)
// and Backspace (onto the line above), once per line. Esc Esc also opens its rewind list, but during a turn the
// first Esc stops the turn instead, so /rewind is typed. Exit: two Ctrl+C within 3 s on an empty box (Ctrl+D Ctrl+D
// too); during a turn the first one stops it.

import { type ControlAction, type ControlStep, CONTROL_ACTIONS, adapterOf, adapters } from "./agents-kit/index.ts";
import { AfError } from "./errors.ts";

export { CONTROL_ACTIONS };
export type { ControlAction, ControlStep };

/**
 * What is typed in the agent's own input box, from its screen with colour codes; "" when empty, undefined when the
 * box is not on screen (a picker or a dialog is), or the agent is not one agent-flow drives. Each adapter's inputText
 * knows how its box looks.
 */
export function inputText(agent: string | undefined, ansiScreen: string): string | undefined {
  return adapterOf(agent)?.inputText(ansiScreen.split("\n"));
}

/**
 * Keys that clear the agent's own input box (pressed only when it has text, see ControlStep). gemini's are pressed
 * again while text is left: each round clears one line.
 */
export const clearBoxKeys = (agent: string | undefined): { keys: string[]; perLine?: boolean } => adapterOf(agent)?.clearBox ?? { keys: ["ctrl+c"] };

export function controlSteps(agent: string | undefined, action: string): ControlStep[] {
  if (!CONTROL_ACTIONS.includes(action as ControlAction)) throw new AfError("bad_action", `unknown action ${action}; one of ${CONTROL_ACTIONS.join(", ")}`);
  const a = adapterOf(agent);
  if (!a) throw new AfError("no_agent", agent ? `controls for ${agent} are not known` : "this pane has no agent");
  return a.controls[action as ControlAction];
}

/**
 * Steering: getting a message into the agent's running turn now. Enter while it works does different things
 * (checked live, claude 2.1.318, codex 0.162.1, omp 18.2.3):
 *   claude   queues it ("ctrl+enter to send now" under the box); Ctrl+Enter sends it now: a running command
 *            moves to the background and the message is answered at once
 *   codex    takes it into the turn, or, while a tool call runs, holds it ("Messages to be submitted after next
 *            tool call (press esc to interrupt and send immediately)"); Esc then sends it now. Esc with
 *            nothing held stops the turn, so it is pressed only while that line is on screen.
 *   omp      sends it now (a running command moves to the background)
 *   gemini   (0.66) queues it ("Queued (press ↑ to edit):" above the box) and sends it when the turn ends; no key
 *            sends it sooner (Esc stops the turn and puts the queued text back in the box). With the experimental
 *            setting experimental.modelSteering on, Enter instead hands it to the running turn as a hint.
 * After typing the message and Enter: wait for `waiting` on screen, then press `keys` (none: the agent holds it).
 */
export const STEER_NOW: Record<string, { waiting: RegExp; keys: string[] } | undefined> = Object.fromEntries(adapters().map((a) => [a.kind, a.steerNow]));

/** What the rewind picker of each agent needs from the user next, for the hint the UI shows. */
export const REWIND_HINT: Record<string, string> = Object.fromEntries(adapters().map((a) => [a.kind, a.rewindHint]));
