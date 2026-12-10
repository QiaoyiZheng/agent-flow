// The colour theme: dark (the default) or light, kept in the browser. The values are CSS variables (styles.css);
// `data-theme` on <html> picks the set.

import { useSyncExternalStore } from "react";

export type Theme = "dark" | "light";
const KEY = "af-theme";
const subs = new Set<() => void>();

const read = (): Theme => (localStorage.getItem(KEY) === "light" ? "light" : "dark");
let theme: Theme = read();
const apply = () => (document.documentElement.dataset.theme = theme);
apply();

export function setTheme(next: Theme) {
  theme = next;
  localStorage.setItem(KEY, next);
  apply();
  subs.forEach((f) => f());
}

export const useTheme = () => useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => theme);
