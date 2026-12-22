import { describe, expect, it } from '@jest/globals';
import { describeChange } from '../lib/approvalText';
import { RESOURCES, formToBody, rowToForm, type ResourceDef } from '../lib/siteDefs';

const zones = RESOURCES.find((r) => r.name === 'zones') as ResourceDef;
const channels = RESOURCES.find((r) => r.name === 'channels') as ResourceDef;

describe('formToBody', () => {
  it('builds a create body with numbers and leaves out empty optional fields', () => {
    const { body, problem } = formToBody(zones, { facilityId: '1', floorId: '', code: 'A03', name: 'Compressors', hazardClass: '', areaClassification: '' }, null);
    expect(problem).toBeNull();
    expect(body).toEqual({ facilityId: 1, code: 'A03', name: 'Compressors' });
  });
  it('sends only changed fields on update, clears with null, and skips fixed fields', () => {
    const before = { id: 4, facilityId: 1, floorId: 2, code: 'A03', name: 'Compressors', hazardClass: 'IIB', areaClassification: null };
    const form = { ...rowToForm(zones, before), facilityId: '2', name: 'Compressor hall', hazardClass: '' };
    expect(formToBody(zones, form, before)).toEqual({ body: { name: 'Compressor hall', hazardClass: null }, problem: null });
    expect(formToBody(zones, rowToForm(zones, before), before).problem).toBe('Nothing has changed.');
  });
  it('reports a missing required field or a bad number', () => {
    expect(formToBody(zones, { facilityId: '1', code: '', name: 'x' }, null).problem).toBe('Code is required.');
    expect(formToBody(channels, { ...rowToForm(channels, null), deviceId: '1', param: 'PV', tag: 'D.PV', measurementType: 'status', unit: 'state', rangeMin: 'low', rangeMax: '1', source: 'gateway', sourceAddress: 'DI1' }, null).problem).toBe(
      'Range low must be a number.',
    );
  });
});

describe('describeChange', () => {
  const cr = (entity: string, payload: unknown, action = 'update') => ({ id: 1, entity, entityId: '7', action, payload, reason: 'r', requestedBy: { id: 1, displayName: 'A' }, requestedAt: '', status: 'pending', decisionNote: null });
  it('shows fault bands before and after', () => {
    expect(describeChange(cr('channel_fault_bands', { channelId: 7, before: [], bands: [{ band: 'valid', maLow: 3.8, maHigh: 20.5 }] }))).toEqual(['Channel 7', 'Now: no bands', 'New: valid 3.8-20.5 mA']);
  });
  it('shows permissions added and removed', () => {
    expect(describeChange(cr('role_permissions', { roleCode: 'operator', add: ['leak.confirm'], remove: [] }))).toEqual(['Role operator', 'Add: leak.confirm']);
  });
  it('falls back to the raw payload for kinds it does not know', () => {
    expect(describeChange(cr('something', { a: 1 }))).toEqual(['{"a":1}']);
  });
});
