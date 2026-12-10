// Helpers for reading an agent's screen.

export const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export const plain = (l: string) => l.replace(ANSI, "").replace(/\r$/, "");

/** The first answer `look` gives for one of the last 25 lines, from the bottom up. */
export function fromBottom<T>(rawLines: string[], look: (text: string, raw: string) => T | undefined): T | undefined {
  for (let i = rawLines.length - 1; i >= Math.max(0, rawLines.length - 25); i--) {
    const r = look(plain(rawLines[i]!), rawLines[i]!);
    if (r !== undefined) return r;
  }
  return undefined;
}

/** The last `n` rows that have text. */
export const bottom = (lines: string[], n: number) => lines.filter((l) => l.trim()).slice(-n);

export const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
export const ESC_ESC = [{ keys: ["esc"] }, { wait: 120 }, { keys: ["esc"] }];
