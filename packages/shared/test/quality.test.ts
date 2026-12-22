import { describe, expect, it } from '@jest/globals';
import { Quality, isGood, isQualityName, qualityName, worstQuality } from '../src/quality.js';

describe('quality', () => {
  it('keeps the stored codes fixed', () => {
    expect(Quality).toEqual({ GOOD: 0, UNCERTAIN: 1, BAD: 2, INHIBITED: 3, STALE: 4, COMM_LOST: 5 });
  });

  it('maps codes to names', () => {
    expect(qualityName(Quality.COMM_LOST)).toBe('COMM_LOST');
  });

  it('recognises quality names', () => {
    expect(isQualityName('STALE')).toBe(true);
    expect(isQualityName('OK')).toBe(false);
    expect(isQualityName(3)).toBe(false);
  });

  it('picks the more severe state', () => {
    expect(worstQuality(Quality.GOOD, Quality.STALE)).toBe(Quality.STALE);
    expect(worstQuality(Quality.BAD, Quality.UNCERTAIN)).toBe(Quality.BAD);
  });

  it('treats only GOOD as good', () => {
    expect(isGood(Quality.GOOD)).toBe(true);
    expect(isGood(Quality.UNCERTAIN)).toBe(false);
  });
});
