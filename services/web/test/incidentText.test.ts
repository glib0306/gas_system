import { describe, expect, it } from '@jest/globals';
import { accountabilityText, accountabilityTotals, eventLabel, incidentChanges, sortIncidents, type Severity } from '../lib/incidentText';

const before = { title: 'Gas in A01', severity: 'serious' as Severity, status: 'open' as const, summary: null, zones: [{ id: 2 }, { id: 1 }] };
const draft = { title: 'Gas in A01', severity: 'serious' as Severity, status: 'open' as const, summary: '', zoneIds: [1, 2], reason: '' };

describe('incidentChanges', () => {
  it('sends only what changed, with the reason', () => {
    expect(incidentChanges(before, { ...draft, severity: 'major', reason: ' second detector ' })).toEqual({ changes: { severity: 'major', reason: 'second detector' }, problem: null });
  });
  it('treats the same zones in another order as no change', () => {
    expect(incidentChanges(before, draft).problem).toBe('Nothing has changed.');
    expect(incidentChanges(before, { ...draft, zoneIds: [2] }).changes).toEqual({ zoneIds: [2] });
  });
  it('asks for a summary before closing and keeps at least one zone', () => {
    expect(incidentChanges(before, { ...draft, status: 'closed' }).problem).toMatch(/summary/);
    expect(incidentChanges(before, { ...draft, status: 'closed', summary: 'Seal replaced, area gas tested clear' }).problem).toBeNull();
    expect(incidentChanges(before, { ...draft, zoneIds: [] }).problem).toBe('Keep at least one zone.');
  });
});

describe('accountability', () => {
  it('counts and words the roll call, missing people first', () => {
    const rows = [{ status: 'missing' }, { status: 'accounted' }, { status: 'injured' }];
    expect(accountabilityTotals(rows)).toEqual({ missing: 1, injured: 1, accounted: 1, total: 3 });
    expect(accountabilityText(rows)).toBe('1 of 3 not yet accounted for, 1 injured.');
    expect(accountabilityText([{ status: 'accounted' }])).toBe('All 1 accounted for.');
    expect(accountabilityText([])).toBe('No roll call yet.');
  });
});

describe('sortIncidents and eventLabel', () => {
  it('puts the most severe open incident first and closed ones last', () => {
    const rows = [
      { id: 1, severity: 'emergency' as Severity, status: 'closed' as const, openedAt: '2026-12-01T10:00:00Z' },
      { id: 2, severity: 'minor' as Severity, status: 'open' as const, openedAt: '2026-12-01T12:00:00Z' },
      { id: 3, severity: 'major' as Severity, status: 'contained' as const, openedAt: '2026-12-01T09:00:00Z' },
      { id: 4, severity: 'major' as Severity, status: 'open' as const, openedAt: '2026-12-01T11:00:00Z' },
    ];
    expect(sortIncidents(rows).map((r) => r.id)).toEqual([4, 3, 2, 1]);
  });
  it('labels known events and words unknown ones', () => {
    expect(eventLabel('leak_confirmed')).toBe('Leak confirmed');
    expect(eventLabel('something_new')).toBe('something new');
  });
});
