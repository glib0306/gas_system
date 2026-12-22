import { describe, expect, it } from '@jest/globals';
import { hashSetupCode, newSetupCode, newTotpSecret, normalizeSetupCode, otpauthUri } from '../src/mfa.js';
import { base32Decode, totp, totpStep } from '../src/totp.js';
import { MFA_PERMISSIONS, mfaGate } from '../src/sessions.js';
import { rolesNeedingMfa } from '../src/users.js';

describe('MFA enrolment helpers', () => {
  it('makes setup codes that are easy to read out and are stored only as a hash', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const { code, hash } = newSetupCode();
      expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
      expect(hash).toHaveLength(32);
      expect(hash.equals(hashSetupCode(code))).toBe(true);
      seen.add(code);
    }
    expect(seen.size).toBe(200);
  });

  it('ignores case, spaces and dashes in a typed setup code', () => {
    expect(normalizeSetupCode(' abcd-efgh jkmn ')).toBe('ABCDEFGHJKMN');
    expect(hashSetupCode('abcd efgh-jkmn').equals(hashSetupCode('ABCD-EFGH-JKMN'))).toBe(true);
    expect(hashSetupCode('ABCD-EFGH-JKMP').equals(hashSetupCode('ABCD-EFGH-JKMN'))).toBe(false);
  });

  it('builds the otpauth URI authenticator apps expect', () => {
    const secret = newTotpSecret();
    expect(secret).toHaveLength(20);
    const uri = otpauthUri('IGPMS S01', 'op.one', secret);
    expect(uri).toMatch(/^otpauth:\/\/totp\/IGPMS%20S01:op\.one\?secret=[A-Z2-7]{32}&issuer=IGPMS%20S01&algorithm=SHA1&digits=6&period=30$/);
    const b32 = /secret=([A-Z2-7]+)/.exec(uri)?.[1] as string;
    expect(base32Decode(b32).equals(secret)).toBe(true);
  });
});

describe('MFA enforcement rules (SDD 10.3)', () => {
  it('holds back only the MFA permissions, and only without MFA', () => {
    const perms = new Set(['monitor.view', 'alarm.view', 'user.manage', 'system.admin', 'change.approve', 'ai.deploy', 'role.manage', 'audit.view']);
    const without = mfaGate(perms, false);
    expect([...without.granted].sort()).toEqual(['alarm.view', 'audit.view', 'monitor.view']);
    expect([...without.withheld].sort()).toEqual(['ai.deploy', 'change.approve', 'role.manage', 'system.admin', 'user.manage']);
    const withMfa = mfaGate(perms, true);
    expect(withMfa.granted).toBe(perms);
    expect(withMfa.withheld.size).toBe(0);
  });

  it('finds the roles that need MFA from their permissions', () => {
    const roles = new Map([
      ['super_admin', { permissions: ['user.manage', 'change.approve'] }],
      ['sys_admin', { permissions: ['user.manage', 'system.admin'] }],
      ['safety_mgr', { permissions: ['alarm.ack', 'change.approve'] }],
      ['ai_eng', { permissions: ['ai.view', 'ai.deploy'] }],
      ['operator', { permissions: ['alarm.ack'] }],
      ['auditor', { permissions: ['audit.view'] }],
    ]);
    expect(rolesNeedingMfa(['operator', 'auditor'], roles)).toEqual([]);
    expect(rolesNeedingMfa(['operator', 'safety_mgr', 'ai_eng', 'sys_admin', 'super_admin', 'unknown'], roles)).toEqual(['safety_mgr', 'ai_eng', 'sys_admin', 'super_admin']);
    expect(MFA_PERMISSIONS).toEqual(['user.manage', 'role.manage', 'system.admin', 'ai.deploy', 'change.approve']);
  });
});

describe('TOTP time steps', () => {
  it('names the step a code belongs to, one step either side', () => {
    const secret = Buffer.from('12345678901234567890');
    const t = 1_700_000_015_000;
    const step = Math.floor(t / 30_000);
    for (const d of [-1, 0, 1]) expect(totpStep(secret, totp(secret, (step + d) * 30_000), t)).toBe(step + d);
    expect(totpStep(secret, totp(secret, (step + 2) * 30_000), t)).toBeNull();
    expect(totpStep(secret, totp(secret, (step - 2) * 30_000), t)).toBeNull();
    expect(totpStep(secret, '12345', t)).toBeNull();
    // RFC 6238 appendix B, SHA-1, T = 59 s: 94287082, whose last six digits are the code.
    expect(totpStep(secret, '287082', 59_000)).toBe(1);
  });
});
