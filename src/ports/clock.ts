export type ClockPort = { now(): Date; sleep(ms: number): Promise<void> };
