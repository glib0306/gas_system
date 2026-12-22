import { describe, expect, it } from '@jest/globals';
import { backoffMs, clean, compose, composeIncident, dedupeKey, describeDelay, incidentDedupeKey, SEVERITY_PRIORITY, type AlarmFacts, type IncidentFacts } from '../src/message.js';

const facts = (over: Partial<AlarmFacts> = {}): AlarmFacts => ({
  alarmId: 42,
  priority: 'CRITICAL',
  message: 'H2S high',
  operatorAction: 'Evacuate the area',
  tag: 'S01-A01-GD-002.PV',
  unit: 'ppm',
  zoneCode: 'A01',
  zoneName: 'Process area',
  raisedAt: Date.parse('2026-12-01T12:00:00Z'),
  raisedValue: 12.345678,
  state: 'UNACK_ACTIVE',
  ...over,
});

describe('compose', () => {
  it('writes a raise notice with every fact an off-site reader needs', () => {
    const { subject, body } = compose(facts(), 0);
    expect(subject).toBe('[IGPMS CRITICAL] H2S high - S01-A01-GD-002.PV');
    expect(body).toContain('CRITICAL alarm raised.');
    expect(body).toContain('Zone: A01 Process area');
    expect(body).toContain('Value when raised: 12.35 ppm');
    expect(body).toContain('Raised: 2026-12-01 12:00:00 UTC');
    expect(body).toContain('State when sent: Active, not acknowledged');
    expect(body).toContain('Operator action: Evacuate the area');
    expect(body).toContain('does not replace the site alarm horn');
  });

  it('marks an escalation in the subject and the first line', () => {
    const { subject, body } = compose(facts(), 300);
    expect(subject).toBe('[IGPMS CRITICAL] Not acknowledged after 5 min: H2S high - S01-A01-GD-002.PV');
    expect(body.split('\n')[0]).toBe('ESCALATION: this CRITICAL alarm has not been acknowledged for 5 min.');
  });

  it('leaves out what is unknown', () => {
    const { subject, body } = compose(facts({ tag: null, unit: null, zoneCode: null, zoneName: null, raisedValue: null, state: 'ODD' }), 0);
    expect(subject).toBe('[IGPMS CRITICAL] H2S high');
    expect(body).not.toContain('Channel:');
    expect(body).not.toContain('Zone:');
    expect(body).not.toContain('Value when raised');
    expect(body).toContain('State when sent: ODD');
  });

  it('strips control characters, so configured text cannot add mail headers', () => {
    const { subject } = compose(facts({ message: 'bad\r\nBcc: x@example.com' }), 0);
    expect(subject).not.toMatch(/[\r\n]/);
    expect(clean('a\u0007b\tc')).toBe('a b\tc');
  });

  it('keeps the subject within the column size', () => {
    expect(compose(facts({ message: 'x'.repeat(400) }), 0).subject).toHaveLength(255);
  });
});

describe('helpers', () => {
  it('describes delays in the largest whole unit', () => {
    expect(describeDelay(7200)).toBe('2 h');
    expect(describeDelay(120)).toBe('2 min');
    expect(describeDelay(90)).toBe('90 s');
  });

  it('backs off from 30 s and stops growing at 15 min', () => {
    expect([0, 1, 2, 3, 10].map(backoffMs)).toEqual([30_000, 30_000, 60_000, 120_000, 900_000]);
  });

  it('makes one key per alarm, route and person', () => {
    expect(dedupeKey(1, 2, 3)).toBe('a1:r2:u3');
  });
});

describe('composeIncident', () => {
  const inc = (over: Partial<IncidentFacts> = {}): IncidentFacts => ({
    incidentId: 7,
    code: 'INC-2026-0007',
    title: 'H2S release at\r\nBcc: x@y pump 3',
    severity: 'major',
    status: 'open',
    facilityName: 'Site 1',
    zones: ['A01', 'A02'],
    openedAt: Date.parse('2026-12-01T12:00:00Z'),
    raised: false,
    ...over,
  });

  it('writes an opening notice with the facility, zones and a pointer to the procedures', () => {
    const { subject, body } = composeIncident(inc());
    expect(subject).toBe('[IGPMS INCIDENT MAJOR] INC-2026-0007 H2S release at  Bcc: x@y pump 3');
    expect(subject).not.toMatch(/[\r\n]/);
    expect(body).toContain('Incident INC-2026-0007 opened, severity major.');
    expect(body).toContain('Zones: A01, A02');
    expect(body).toContain('Opened: 2026-12-01 12:00:00 UTC');
    expect(body).toContain('Emergency screen');
  });

  it('says when the severity went up', () => {
    const { subject, body } = composeIncident(inc({ severity: 'emergency', raised: true, zones: [] }));
    expect(subject).toContain('Severity raised: ');
    expect(body).toContain('is now emergency');
    expect(body).not.toContain('Zones:');
  });

  it('maps severity to the alarm priority routes use, and keys one message per severity', () => {
    expect(SEVERITY_PRIORITY).toEqual({ minor: 'MEDIUM', serious: 'HIGH', major: 'CRITICAL', emergency: 'CRITICAL' });
    expect(incidentDedupeKey(7, 'major', 2, 3)).toBe('i7:major:r2:u3');
  });
});
