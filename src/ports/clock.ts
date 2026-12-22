export type ClockPort = {
  now(): Date;
  sleep(ms: number): Promise<void>;
  /** Tells a replay clock whether a case is in progress, so it can pace work and quiet time differently; the live clock ignores it. */
  busy?(flag: boolean): void;
};
