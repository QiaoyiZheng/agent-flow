// af server entry point.

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { connect } from "node:net";
import { loadConfig, writeClaudeSettings } from "./agents.ts";
import { Herdr, type TerminalBackend } from "./herdr.ts";
import { Afd } from "./afd-backend.ts";
import { DualBackend } from "./dual-backend.ts";
import { Teams } from "./teams.ts";
import { makeTranscriptAccess } from "./access.ts";
import { serve } from "./api.ts";
import { Workspaces } from "./workspaces.ts";
import { type AfdDeploy, RemoteMachine } from "./remote.ts";
import { AFD_VERSION } from "../../afd/src/daemon.ts";
import { Notices } from "./notices.ts";
import { PlaybookLibrary } from "./playbooks.ts";
import { deliverSkillText, handoffSkillText, installSkills, skillText, withMark } from "./skills.ts";
import { RemoteAf } from "./remote-af.ts";

export const afHome = () => process.env.AF_HOME ?? join(homedir(), ".agent-flow");
const repoRoot = resolve(import.meta.dir, "../../..");

export function backendChoice(home: string): "afd" | "herdr" {
  let fromConfig: unknown;
  try {
    fromConfig = JSON.parse(readFileSync(join(home, "config.json"), "utf8")).backend;
  } catch {}
  return (process.env.AF_BACKEND ?? fromConfig) === "afd" ? "afd" : "herdr";
}

/**
 * afd on this machine: started when its socket does not answer, as a process of its own that outlives this server
 * (its terminals with it). Its state and log are under <home>/afd.
 */
export function localAfd(home: string) {
  const dir = join(home, "afd");
  const sock = join(dir, "afd.sock");
  const start = async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const log = Bun.file(join(dir, "afd.log"));
    const p = Bun.spawn([process.execPath, join(repoRoot, "packages/afd/src/main.ts"), "--dir", dir, "--sock", sock], { stdin: "ignore", stdout: log, stderr: log, cwd: homedir() });
    p.unref();
  };
  return new Afd(sock, { start, machinesFile: join(home, "afd-machines.json") });
}

/**
 * afd for another machine: one file built here for that machine's system (bun build --compile), kept under
 * <home>/afd-builds by version.
 */
export function afdDeploy(home: string): AfdDeploy {
  const building = new Map<string, Promise<string>>();
  return {
    version: String(AFD_VERSION),
    binary(os, arch) {
      const cpu = /^(x86_64|amd64)$/i.test(arch) ? "x64" : /^(aarch64|arm64)$/i.test(arch) ? "arm64" : undefined;
      const sys = os === "linux" || os === "darwin" ? os : undefined;
      if (!cpu || !sys) return Promise.reject(new Error(`agent-flow's terminal daemon is not built for ${os} ${arch}`));
      const target = `bun-${sys}-${cpu}`;
      const out = join(home, "afd-builds", `afd-${AFD_VERSION}-${sys}-${cpu}`);
      let job = building.get(target);
      if (!job) {
        job = (async () => {
          if (existsSync(out)) return out;
          mkdirSync(join(home, "afd-builds"), { recursive: true });
          const p = Bun.spawn([process.execPath, "build", "--compile", `--target=${target}`, join(repoRoot, "packages/afd/src/main.ts"), "--outfile", `${out}.tmp`], { stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_BE_BUN: "1" } });
          const err = await new Response(p.stderr).text();
          if ((await p.exited) !== 0 || !existsSync(`${out}.tmp`)) throw new Error(`could not build the terminal daemon for ${sys} ${cpu}: ${err.trim().split("\n").at(-1)}`);
          Bun.spawnSync(["mv", "-f", `${out}.tmp`, out]);
          return out;
        })();
        building.set(target, job);
        job.catch(() => building.delete(target));
      }
      return job;
    },
  };
}

/** Write ~/.agent-flow/bin/af so agents (and the user) can call the CLI. */
function installShim(home: string) {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, "af");
  // the server's socket is the default, so sessions started outside agent-flow (af here) reach this server
  // `af viewer` (the process in a viewer pane) is a bash script: a dozen viewer panes would be a dozen bun processes
  const viewer = join(repoRoot, "packages/cli/src/viewer.sh");
  writeFileSync(
    shim,
    `#!/bin/sh\nexport AF_SELF="$0"\nexport AF_SOCK="\${AF_SOCK:-${join(home, "server.sock")}}"\n[ "$1" = viewer ] && [ -x /bin/bash ] && exec /bin/bash "${viewer}"\nexec "${process.execPath}" "${join(repoRoot, "packages/cli/src/main.ts")}" "$@"\n`,
  );
  chmodSync(shim, 0o755);
  return bin;
}

const socketAlive = (path: string) =>
  new Promise<boolean>((res) => {
    const s = connect(path);
    s.on("connect", () => (s.end(), res(true)));
    s.on("error", () => res(false));
  });

export async function main(argv: string[]) {
  const home = afHome();
  mkdirSync(home, { recursive: true });
  const port = Number(argv[argv.indexOf("--port") + 1] || process.env.AF_PORT || 7477);
  const sock = process.env.AF_SOCK ?? join(home, "server.sock");
  if (existsSync(sock)) {
    if (await socketAlive(sock)) {
      console.error(`af server is already running (${sock})`);
      process.exit(1);
    }
    rmSync(sock);
  }
  const tokenFile = join(home, "token");
  if (!existsSync(tokenFile)) writeFileSync(tokenFile, crypto.randomUUID().replace(/-/g, ""), { mode: 0o600 });
  const token = readFileSync(tokenFile, "utf8").trim();

  // the terminal backend: afd (agent-flow's own daemon; AF_BACKEND=afd or "backend": "afd" in config.json), else Herdr
  const useAfd = backendChoice(home) === "afd";
  // with afd, the Herdr server used before it is shown next to it while it runs (dual-backend.ts)
  const herdr = new Herdr();
  const backend: TerminalBackend = useAfd ? new DualBackend(localAfd(home), herdr) : herdr;
  await backend.listAgents().catch((e) => {
    console.error(useAfd ? `${(e as Error).message}\nThe terminal daemon (afd) did not start; see ${join(home, "afd", "afd.log")}.` : `${(e as Error).message}\nStart Herdr first (run \`herdr\` in a terminal).`);
    process.exit(1);
  });
  const binDir = installShim(home);
  const config = { ...loadConfig(home), claudeSettings: writeClaudeSettings(home, sock, join(binDir, "af")) };
  const playbooks = new PlaybookLibrary(join(repoRoot, "packages/skill/playbooks"), join(home, "playbooks"));
  const notices = new Notices();
  const w = new Workspaces({
    home,
    backend,
    notify: (level, source, text, detail) => notices.add(level, source, text, detail),
    paneEnv: () => ({ AF_SOCK: sock, PATH: `${binDir}:${process.env.PATH ?? ""}` }),
    remote: (spec, onChange) => {
      // with afd here, afd there too (put there by agent-flow); with Herdr here, that machine's Herdr
      // (a machine from Herdr's own list keeps its Herdr; one added under afd gets afd)
      if (useAfd && spec.backend !== "herdr") {
        const remote = new RemoteMachine(spec, join(home, "ssh"), onChange, afdDeploy(home));
        return { remote, backend: () => new Afd(remote.sock) };
      }
      const remote = new RemoteMachine(spec, join(home, "ssh"), onChange);
      return { remote, backend: () => new Herdr(herdr.bin, remote.sock, (p, mode, cols, rows) => remote.terminalArgv(p, mode, cols, rows)) };
    },
  });
  await w.start();
  let access: ReturnType<typeof makeTranscriptAccess> | undefined;
  const o = new Teams({ home, backend, w, sock, binDir, protocolDir: join(repoRoot, "packages/skill"), config, playbooks, peek: (pane) => access!.peek(pane) });
  access = makeTranscriptAccess(o, w);
  const n = o.load();
  o.start(1000);
  // AF_SECOND_SERVER=1: a server next to the main one (tests, trying a branch): it does not rewrite the skills in the
  // user's skill folders, and does not hand over documents agents change (the main server does both)
  const second = process.env.AF_SECOND_SERVER === "1";
  const api = serve(o, w, { sock, port, token, home, backend, webDir: join(repoRoot, "packages/web/dist"), notices, access, watchDocs: !second, sleep: !second });
  // af on connected SSH machines (remote-af.ts); not from a second server, which would take over their af.sock
  const remoteAf = second ? undefined : new RemoteAf({ home, w, teams: o, handler: api.handler, cliMain: join(repoRoot, "packages/cli/src/main.ts"), skillText: (af) => withMark(skillText(af)), deliverText: (af) => withMark(deliverSkillText(af)), handoffText: (af) => withMark(handoffSkillText(af)), log: (m) => console.log(m) });
  remoteAf?.start();
  writeFileSync(join(home, "server.json"), JSON.stringify({ pid: process.pid, port, sock, url: `http://127.0.0.1:${port}/?token=${token}` }));
  console.log(`agent-flow server: ${n} team(s) loaded`);
  console.log(`  UI:     http://127.0.0.1:${port}/?token=${token}`);
  console.log(`  socket: ${sock}`);
  console.log(`  af CLI: ${join(binDir, "af")}  (add ${binDir} to PATH)`);
  if (!second) {
    const r = installSkills(join(binDir, "af"));
    for (const f of r.written) console.log(`  skill:  ${f}`);
    for (const f of r.skipped) console.log(`  skill:  ${f} is not agent-flow's (a skill of yours with the same name): left alone`);
  }
  const shutdown = () => {
    o.stop();
    remoteAf?.stop();
    w.stop();
    rmSync(sock, { force: true });
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) await main(process.argv.slice(2));
