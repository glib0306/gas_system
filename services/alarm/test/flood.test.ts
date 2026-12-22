import { describe, expect, it } from '@jest/globals';
import { FloodDetector } from '../src/flood.js';

describe('FloodDetector', () => {
  it('reports a flood above 10 alarms in 10 minutes', () => {
    const f = new FloodDetector();
    for (let i = 0; i < 10; i++) f.record(i * 1000);
    expect(f.isFlood(10_000)).toBe(false);
    f.record(11_000);
    expect(f.isFlood(11_000)).toBe(true);
  });

  it('ends the flood once old alarms leave the window', () => {
    const f = new FloodDetector(2, 60_000);
    f.record(0);
    f.record(1000);
    f.record(2000);
    expect(f.isFlood(2000)).toBe(true);
    expect(f.isFlood(60_000)).toBe(false);
  });
});
