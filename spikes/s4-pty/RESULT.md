# S4: Bun's built-in PTY for afd (2026-12-10, Bun 1.3.14, macOS)

`Bun.spawn(cmd, { terminal: { cols, rows, data } })`. Run: `bun spikes/s4-pty/pty.ts`.

- size and resize reach the shell (`stty size`): pass
- echo of a key: 5.5 ms at the median (the test polls every 5 ms)
- `seq 1 200000` (1.5 MB): all of it in 186 ms, last line intact
- Ctrl+C stops a foreground command; UTF-8 passes
- the foreground process group of the terminal: `ps -o tpgid=` of the shell

Enough for afd: no node-pty, no native host. (The script ends hanging: it leaves a background job, and zsh then
refuses the first `exit`. Not Bun's doing.)
