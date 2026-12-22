import { describe, expect, it } from '@jest/globals';
import type { AlarmRow, ChannelReading } from '../lib/display.js';
import { deviceMarker, labelPoint, planExtent, toLatLng } from '../lib/plan.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const reading = (over: Partial<ChannelReading> = {}): ChannelReading => ({
  value: 12.34,
  quality: 'GOOD',
  flags: 0,
  ts: '2026-12-01T11:59:59Z',
  unit: '%LEL',
  rangeMin: 0,
  rangeMax: 100,
  lastGoodValue: 12.34,
  lastGoodTs: '2026-12-01T11:59:59Z',
  ...over,
});
const alarm = (over: Partial<AlarmRow>): AlarmRow => ({
  id: 1,
  ruleId: 1,
  channelId: 101,
  channelTag: null,
  zoneId: 1,
  zoneCode: null,
  zoneName: null,
  priority: 'HIGH',
  state: 'ACK_ACTIVE',
  message: '',
  operatorAction: '',
  advisory: false,
  latching: false,
  unit: null,
  setpoint: null,
  raisedAt: null,
  raisedValue: null,
  ackedAt: null,
  ackedBy: null,
  stateChangedAt: null,
  shelvedUntil: null,
  ...over,
});
const chans = [
  { id: 100, param: 'FLT' },
  { id: 101, param: 'PV' },
];

describe('toLatLng', () => {
  it('flips y so the top of the image is the top of the map', () => {
    expect(toLatLng(10, 0, 600)).toEqual([600, 10]);
    expect(toLatLng(10, 600, 600)).toEqual([0, 10]);
  });
});

describe('deviceMarker', () => {
  it('shows a good PV reading as a number and opens the PV channel', () => {
    expect(deviceMarker(chans, new Map([[101, reading()]]), [], NOW)).toEqual({ kind: 'good', text: '12.3 %LEL', unacked: false, channelId: 101 });
  });

  it('shows the state, not a number, when the reading is not good', () => {
    expect(deviceMarker(chans, new Map([[101, reading({ quality: 'COMM_LOST' })]]), [], NOW)).toMatchObject({ kind: 'fault', text: 'Comm lost' });
    expect(deviceMarker(chans, new Map(), [], NOW)).toMatchObject({ kind: 'none', text: 'No reading' });
  });

  it('marks an alarm on any channel of the device with its highest priority', () => {
    const m = deviceMarker(
      chans,
      new Map([[101, reading()]]),
      [alarm({ channelId: 100, priority: 'MEDIUM', state: 'UNACK_ACTIVE' }), alarm({ ruleId: 2, priority: 'CRITICAL' }), alarm({ ruleId: 3, channelId: 999, priority: 'LOW' })],
      NOW,
    );
    expect(m).toEqual({ kind: 'alarm', priority: 'CRITICAL', text: '12.3 %LEL', unacked: true, channelId: 101 });
  });

  it('uses the first channel when there is no PV', () => {
    expect(deviceMarker([{ id: 7, param: 'RUN' }], new Map(), [], NOW).channelId).toBe(7);
    expect(deviceMarker([], new Map(), [], NOW)).toEqual({ kind: 'none', text: 'No reading', unacked: false });
  });
});

describe('planExtent and labelPoint', () => {
  it('uses the image size when there is a plan', () => {
    expect(planExtent({ width: 800, height: 600 }, [], [])).toEqual({ width: 800, height: 600 });
  });

  it('boxes the outlines and devices when there is no plan', () => {
    expect(planExtent(null, [{ points: [[0, 0], [100, 0], [100, 50]] }, { points: null }], [{ x: 200, y: 10 }, { x: null, y: null }])).toEqual({ width: 210, height: 53 });
    expect(planExtent(null, [{ points: null }], [{ x: null, y: null }])).toBeNull();
  });

  it('labels a polygon at the top-left corner of its box', () => {
    expect(labelPoint([[40, 10], [100, 0], [100, 50], [20, 60]])).toEqual([20, 0]);
  });
});
