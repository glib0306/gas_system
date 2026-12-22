/**
 * Drops repeated gateway batches (SDD 4.2 step 1). MQTT QoS 1 can deliver a
 * batch more than once, and a gateway may resend after a reconnect.
 */
export class SequenceTracker {
  private readonly perGateway = new Map<string, { seen: Set<number>; order: number[] }>();

  constructor(private readonly windowSize = 10_000) {}

  /** Returns true if this batch was already seen. Otherwise records it and returns false. */
  isDuplicate(gateway: string, seq: number): boolean {
    let entry = this.perGateway.get(gateway);
    if (entry === undefined) {
      entry = { seen: new Set(), order: [] };
      this.perGateway.set(gateway, entry);
    }
    if (entry.seen.has(seq)) return true;
    entry.seen.add(seq);
    entry.order.push(seq);
    if (entry.order.length > this.windowSize) {
      entry.seen.delete(entry.order.shift() as number);
    }
    return false;
  }
}
