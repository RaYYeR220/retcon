// Runs one case in its own process with a coder that hangs on round 1, so a test can SIGKILL it mid-flight.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { runCase } from "../../src/crew/case-workflow.ts";
import type { CoderPort } from "../../src/ports/coder.ts";
import { fakeClock } from "../crew/fakes.ts";
import { driftCase, finding, makeRig } from "./rig.ts";

const dir = process.argv[2] as string;
process.env.OMEGA_TOOL_JOURNAL_DIR = join(dir, "journal");

const rig = await makeRig({
  dir,
  night: "test",
  clock: fakeClock(),
  investigateFn: async () => {
    appendFileSync(join(dir, "investigate-calls.txt"), "x\n");
    return finding("KEEP");
  },
});
const hangingCoder: CoderPort = {
  run: () => {
    rig.log.line("test", "codify_1 started");
    return new Promise(() => setInterval(() => undefined, 1000));
  },
};
rig.coder = hangingCoder;
await runCase(driftCase("crash1"), rig, rig.store);
