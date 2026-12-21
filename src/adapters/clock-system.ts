import type { ClockPort } from "../ports/clock.ts";

export const systemClock: ClockPort = {
  now: () => new Date(),
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};
