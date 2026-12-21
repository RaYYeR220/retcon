import { parseArgs } from "node:util";
import { nodeExec } from "../adapters/exec-node.ts";
import { systemClock } from "../adapters/clock-system.ts";
import { RunLog, nightId } from "../durability/runlog.ts";
import { loadCatalog } from "./catalog.ts";
import { loadSchedule, runSchedule } from "./replayer.ts";

/** `retcon oncall [--schedule schedules/night.yaml] [--start now]` */
export async function oncallCommand(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      schedule: { type: "string", default: "schedules/night.yaml" },
      start: { type: "string", default: "now" },
      scenarios: { type: "string", default: "scenarios" },
    },
  });
  const start = values.start === "now" ? new Date() : new Date(values.start);
  if (Number.isNaN(start.getTime())) {
    console.error(`oncall: invalid --start "${values.start}", use "now" or an ISO timestamp`);
    return 2;
  }
  const catalog = loadCatalog(values.scenarios);
  const items = loadSchedule(values.schedule);
  const log = new RunLog("runs", nightId(start), systemClock);
  await runSchedule(items, catalog, { exec: nodeExec, clock: systemClock, log, start });
  return 0;
}
