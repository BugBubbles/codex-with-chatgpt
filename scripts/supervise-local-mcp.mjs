import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Restart only the exited child. Upstream protocol health belongs to the Bridge. */
export function supervise(specs, { restartDelayMs = 10_000, log = console.error } = {}) {
  let stopping = false;
  const children = new Map();
  const timers = new Set();
  const launch = (spec) => {
    if (stopping) return;
    const child = spawn(spec.command, spec.args ?? [], { cwd: spec.cwd, env: process.env, stdio: "inherit" });
    children.set(spec.name, child);
    child.on("error", (error) => log(`${spec.name}: ${error.message}`));
    child.once("close", (code, signal) => {
      children.delete(spec.name);
      if (stopping) return;
      log(`${spec.name} exited (${signal ?? code}); restarting only this process.`);
      const timer = setTimeout(() => { timers.delete(timer); launch(spec); }, restartDelayMs);
      timers.add(timer);
    });
  };
  for (const spec of specs) launch(spec);
  return {
    children,
    async stop() {
      stopping = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await Promise.all([...children.values()].map((child) => new Promise((resolve) => {
        const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
        child.once("close", () => { clearTimeout(timer); resolve(); });
        child.kill("SIGTERM");
      })));
    },
  };
}

function loadServiceSpecs(argv) {
  const flagIndex = argv.indexOf("--config");
  const configPath = (flagIndex >= 0 ? argv[flagIndex + 1] : undefined) ?? process.env.C2C_SUPERVISOR_CONFIG;
  if (configPath) {
    const parsed = JSON.parse(fs.readFileSync(path.resolve(configPath), "utf8"));
    if (!Array.isArray(parsed)) throw new Error("Supervisor config must be a JSON array of { name, command, args?, cwd? }.");
    return parsed;
  }
  if (process.env.C2C_SUPERVISOR_SERVICES?.trim()) {
    const parsed = JSON.parse(process.env.C2C_SUPERVISOR_SERVICES);
    if (!Array.isArray(parsed)) throw new Error("C2C_SUPERVISOR_SERVICES must be a JSON array.");
    return parsed;
  }
  return [];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const wsIndex = process.argv.indexOf("--workspace");
  const workspace = path.resolve((wsIndex >= 0 ? process.argv[wsIndex + 1] : undefined) ?? process.cwd());
  const services = loadServiceSpecs(process.argv);
  const supervisor = supervise([
    ...services,
    { name: "Bridge", command: process.execPath, args: ["bin/c2c.js", "serve", "--workspace", workspace, "--tunnel"], cwd: root },
  ]);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void supervisor.stop().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
