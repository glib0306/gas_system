import { describe, expect, it } from '@jest/globals';
import { validateRule } from '../src/config.js';
import { checkRoles } from '../src/users.js';

const base = { channelId: 101, type: 'HIGH', priority: 'HIGH', setpoint: 20, deadband: 2, message: 'CH4 high', operatorAction: 'Check the area' };

describe('validateRule', () => {
  it('fills defaults and clears fields the type does not use', () => {
    const r = validateRule({ ...base, ratePerMin: 5, qualityMask: 4, discreteValue: 1 });
    expect(r).toMatchObject({ setpoint: 20, deadband: 2, ratePerMin: null, qualityMask: null, discreteValue: null, onDelayMs: 0, latching: false, enabled: true, cause: null });
  });

  it('clears the setpoint when the type changes to RATE', () => {
    const r = validateRule({ ...base, type: 'RATE', ratePerMin: 5, rateWindowS: 60 });
    expect(r).toMatchObject({ setpoint: null, deadband: null, ratePerMin: 5, rateWindowS: 60 });
  });

  it.each([
    [{ ...base, setpoint: undefined }, 'setpoint and deadband'],
    [{ ...base, type: 'RATE' }, 'ratePerMin'],
    [{ ...base, type: 'QUALITY' }, 'qualityMask'],
    [{ ...base, type: 'DISCRETE' }, 'discreteValue'],
    [{ ...base, type: 'SYSTEM' }, 'type must be'],
    [{ ...base, priority: 'URGENT' }, 'priority must be'],
    [{ ...base, deadband: -1 }, 'deadband'],
    [{ ...base, onDelayMs: 1.5 }, 'whole number'],
    [{ ...base, channelId: undefined }, 'channelId is required'],
    [{ ...base, message: '' }, 'message'],
    [{ ...base, version: 3 }, 'unknown field version'],
    [{ ...base, qualityMask: 64, type: 'QUALITY' }, 'qualityMask'],
  ] as [Record<string, unknown>, string][])('rejects %j', (input, msg) => {
    expect(() => validateRule(input)).toThrow(msg);
  });

  it('treats blank optional text as empty', () => {
    expect(validateRule({ ...base, cause: '  ', consequence: 'Fire' })).toMatchObject({ cause: null, consequence: 'Fire' });
  });
});

describe('checkRoles', () => {
  const roles = new Map([
    ['operator', { id: 4, permissions: ['alarm.ack', 'monitor.view'] }],
    ['super_admin', { id: 1, permissions: ['user.manage', 'role.manage', 'audit.view'] }],
    ['auditor', { id: 11, permissions: ['audit.view', 'monitor.view'] }],
    ['ai_eng', { id: 8, permissions: ['ai.view', 'ai.deploy'] }],
    ['safety_mgr', { id: 3, permissions: ['alarm.ack', 'change.approve'] }],
  ]);
  const sysAdmin = new Set(['user.manage', 'system.admin', 'monitor.view']);

  it('lets a user manager give operating roles they do not hold', () => {
    expect(checkRoles(['operator', 'operator'], roles, sysAdmin)).toEqual({ ids: [4], codes: ['operator'] });
  });

  it('refuses roles with privileged permissions the granter lacks', () => {
    expect(() => checkRoles(['super_admin'], roles, sysAdmin)).toThrow('role.manage, audit.view');
    expect(() => checkRoles(['auditor'], roles, sysAdmin)).toThrow('audit.view');
  });

  it('keeps the auditor role on its own', () => {
    const all = new Set(['user.manage', 'role.manage', 'audit.view']);
    expect(() => checkRoles(['auditor', 'operator'], roles, all)).toThrow('cannot be combined');
    expect(checkRoles(['auditor'], roles, all).codes).toEqual(['auditor']);
  });

  it('lets holders of role.manage give and take AI Engineer without deploying themselves', () => {
    const superAdmin = new Set(['user.manage', 'role.manage', 'system.admin', 'change.approve', 'audit.view']);
    expect(checkRoles(['ai_eng'], roles, superAdmin)).toEqual({ ids: [8], codes: ['ai_eng'] });
    expect(() => checkRoles(['ai_eng'], roles, sysAdmin)).toThrow('ai.deploy');
    // The exception covers ai.deploy only.
    expect(() => checkRoles(['safety_mgr'], roles, new Set(['user.manage', 'role.manage']))).toThrow('change.approve');
  });

  it('never lets one user deploy AI models and approve changes', () => {
    const all = new Set(['user.manage', 'role.manage', 'change.approve', 'audit.view', 'ai.deploy']);
    expect(() => checkRoles(['ai_eng', 'safety_mgr'], roles, all)).toThrow('cannot deploy AI models and approve changes');
    expect(checkRoles(['ai_eng', 'operator'], roles, all).codes).toEqual(['ai_eng', 'operator']);
  });

  it('rejects unknown roles and bad input', () => {
    expect(() => checkRoles(['pilot'], roles, sysAdmin)).toThrow('unknown role pilot');
    expect(() => checkRoles('operator', roles, sysAdmin)).toThrow('list of role codes');
    expect(() => checkRoles([1], roles, sysAdmin)).toThrow('list of role codes');
  });
});
