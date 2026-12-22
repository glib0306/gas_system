/**
 * Alarm flood detection for one operator console (SDD 5.4).
 * A flood is more than `threshold` new alarms within `windowMs`.
 */
export class FloodDetector {
  private times: number[] = [];

  constructor(
    private readonly threshold = 10,
    private readonly windowMs = 10 * 60 * 1000,
  ) {}

  record(ts: number): void {
    this.times.push(ts);
    this.prune(ts);
  }

  isFlood(now: number): boolean {
    this.prune(now);
    return this.times.length > this.threshold;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.times.length > 0 && (this.times[0] as number) <= cutoff) this.times.shift();
  }
}
