// afd's entry: `afd [--dir <state folder>] [--sock <socket>]`. Listens on a Unix socket (mode 0600) until told to
// stop (SIGTERM, or the `shutdown` request). It is started detached by the af server and outlives it: an interrupt
// or a hang-up meant for whoever started it is not for the daemon.

import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AFD_VERSION, Daemon } from "./daemon.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const alive = (path: string) =>
  new Promise<boolean>((res) => {
    if (!existsSync(path)) return res(false);
    const s = connect(path);
    const t = setTimeout(() => (s.destroy(), res(false)), 1500);
    s.on("connect", () => (clearTimeout(t), s.end(), res(true)));
    s.on("error", () => (clearTimeout(t), res(false)));
  });

/** Serve a daemon on a Unix socket. */
export function listenOn(daemon: Daemon, sock: string) {
  return Bun.listen<{ data: (c: Uint8Array) => void; close: () => void }>({
    unix: sock,
    socket: {
      open(s) {
        // a slow reader's output waits here, in order
        const queue: Buffer[] = [];
        let blocked = false;
        const pump = () => {
          while (queue.length) {
            const chunk = queue[0]!;
            const n = s.write(chunk);
            if (n < 0) return;
            if (n < chunk.length) {
              queue[0] = chunk.subarray(n);
              blocked = true;
              return;
            }
            queue.shift();
          }
          blocked = false;
        };
        (s as any).pump = pump;
        const c = daemon.connect((line) => {
          queue.push(Buffer.from(line));
          if (!blocked) pump();
        });
        s.data = { data: c.data, close: c.close };
      },
      data(s, chunk) {
        s.data.data(chunk);
      },
      drain(s) {
        (s as any).pump?.();
      },
      close(s) {
        s.data?.close();
      },
      error(s) {
        s.data?.close();
      },
    },
  });
}

export async function main() {
  if (process.argv.includes("--version")) return console.log(String(AFD_VERSION));
  // is a daemon listening on --sock? ("ok" or "down": for a machine without nc)
  if (process.argv.includes("--ping")) return console.log((await alive(arg("--sock") ?? "")) ? "ok" : "down");
  const dir = arg("--dir") ?? join(process.env.AF_HOME ?? join(homedir(), ".agent-flow"), "afd");
  const sock = arg("--sock") ?? join(dir, "afd.sock");
  mkdirSync(dirname(sock), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (await alive(sock)) {
    console.error(`afd is already running (${sock})`);
    process.exit(0);
  }
  rmSync(sock, { force: true });
  const daemon = new Daemon(dir);
  daemon.cleanRun();
  listenOn(daemon, sock);
  chmodSync(sock, 0o600);
  writeFileSync(join(dir, "afd.json"), JSON.stringify({ pid: process.pid, sock, version: AFD_VERSION, startedAt: new Date().toISOString() }));
  console.log(`afd ${AFD_VERSION} listening on ${sock} (pid ${process.pid})`);
  process.on("SIGINT", () => {});
  process.on("SIGHUP", () => {});
  process.on("SIGTERM", () => {
    rmSync(sock, { force: true });
    daemon.stop();
  });
}

if (import.meta.main) await main();
