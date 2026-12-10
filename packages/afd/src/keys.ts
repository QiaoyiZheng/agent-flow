// Logical keys ("esc", "ctrl+c", "up") to the bytes a terminal sends for them.

const NAMED: Record<string, string> = {
  esc: "\x1b",
  escape: "\x1b",
  enter: "\r",
  return: "\r",
  tab: "\t",
  "shift+tab": "\x1b[Z",
  backspace: "\x7f",
  delete: "\x1b[3~",
  space: " ",
  home: "\x1b[H",
  end: "\x1b[F",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
  // modifyOtherKeys / CSI u forms: what a terminal sends when the program asked to tell these apart from Enter
  "ctrl+enter": "\x1b[13;5u",
  "shift+enter": "\x1b[13;2u",
  "alt+enter": "\x1b\r",
};

const ARROWS: Record<string, string> = { up: "A", down: "B", right: "C", left: "D" };

/** The bytes for one logical key. `appCursor`: the program put the cursor keys in application mode (DECCKM). */
export function keyBytes(key: string, appCursor = false): string {
  const k = key.trim().toLowerCase();
  if (ARROWS[k]) return `${appCursor ? "\x1bO" : "\x1b["}${ARROWS[k]}`;
  if (NAMED[k] !== undefined) return NAMED[k]!;
  const ctrl = k.match(/^ctrl\+(.)$/);
  if (ctrl) {
    const c = ctrl[1]!;
    if (c >= "a" && c <= "z") return String.fromCharCode(c.charCodeAt(0) - 96);
    if (c === "[") return "\x1b";
    if (c === "\\") return "\x1c";
    if (c === "]") return "\x1d";
    if (c === " " || c === "@") return "\x00";
  }
  const alt = k.match(/^(?:alt|meta)\+(.)$/);
  if (alt) return `\x1b${alt[1]}`;
  // anything else is typed as it is (a digit, a letter, a word)
  return key;
}
