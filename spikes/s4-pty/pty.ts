// Spike: is Bun's built-in PTY (Bun.spawn `terminal`) enough for afd?
const out: Uint8Array[] = [];
let bytes = 0;
const t0 = performance.now();
const proc = Bun.spawn(["/bin/zsh", "-f", "-i"], {
  cwd: process.env.HOME,
  env: { ...process.env, TERM: "xterm-256color", PS1: "$ " },
  terminal: {
    cols: 100,
    rows: 30,
    data(_term: unknown, data: Uint8Array) {
      out.push(data.slice());
      bytes += data.length;
    },
  },
} as any);
const term = (proc as any).terminal;
console.log("terminal methods:", term ? Object.getOwnPropertyNames(Object.getPrototypeOf(term)).join(",") : term, "pid", proc.pid);
const text = () => Buffer.concat(out).toString("utf8");
const wait = async (re: RegExp, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) if (re.test(text())) return true;
  return false;
};
term.write("stty size; tty\n");
console.log("size 30 100:", await wait(/30 100/), "tty:", text().match(/\/dev\/ttys\d+/)?.[0]);
term.resize(120, 40);
term.write("stty size\n");
console.log("resized 40 120:", await wait(/40 120/));
const lat: number[] = [];
for (let i = 0; i < 30; i++) {
  const mark = `k${i}q`;
  const s = performance.now();
  term.write(mark);
  await wait(new RegExp(mark), 1000);
  lat.push(performance.now() - s);
}
lat.sort((a, b) => a - b);
console.log("echo ms p50/p90:", lat[15]!.toFixed(1), lat[27]!.toFixed(1), "(5 ms poll floor)");
term.write("\x15");
out.length = 0; bytes = 0;
const s = performance.now();
term.write("seq 1 200000; echo DONE-$((1+1))\n");
console.log("seq done:", await wait(/DONE-2/, 20000), "bytes", bytes, "ms", (performance.now() - s).toFixed(0), "last line ok:", /200000\r?\n/.test(text().slice(-200)));
out.length = 0;
term.write("sleep 30\n"); await Bun.sleep(200); term.write("\x03"); term.write("echo 中文-✓\n");
console.log("ctrl+c + unicode:", await wait(/中文-✓\r?\n/));
// foreground process of the tty
term.write("sleep 5 &\nsleep 7\n"); await Bun.sleep(300);
const tty = (await Bun.$`ps -o tty= -p ${proc.pid}`.text()).trim();
console.log("ps on tty:", (await Bun.$`ps -t ${tty} -o pid=,tpgid=,pgid=,stat=,command=`.text()).trim().split("\n").join(" | "));
term.write("\x03");
term.write("exit\n");
console.log("exit code:", await proc.exited, "total ms", (performance.now() - t0).toFixed(0));
