// Replays a recorded night in its own process, so a test can SIGKILL it mid-night and start it again on the same runs dir.
// Usage: node replay-child.ts <callsFile> <runsDir> <night> <paceIdle>
import { loadRecords } from "../../src/adapters/record.ts";
import { DEFAULTS } from "../../src/config.ts";
import { runNight } from "../../src/crew/night.ts";
import { recordedWindow, replayDeps } from "../../src/wiring.ts";

const [callsFile, dir, night, paceIdle] = process.argv.slice(2) as [string, string, string, string];
const cfg = { ...DEFAULTS, runsDir: dir, tickSeconds: 60, fleet: { ...DEFAULTS.fleet, repo: "a/b" } };
const window = recordedWindow(loadRecords(callsFile));
const deps = await replayDeps(cfg, callsFile, night, { speed: 1, dir, paceIdle: Number(paceIdle) });
try {
  const until = new Date(window.end.getTime() + cfg.tickSeconds * 1000);
  await runNight({ until, tickSeconds: cfg.tickSeconds, leaseMs: 60_000, night }, deps);
} finally {
  deps.store.close();
}
