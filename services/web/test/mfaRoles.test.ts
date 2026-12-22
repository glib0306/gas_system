import { describe, expect, it } from '@jest/globals';
import { MFA_PERMISSIONS as API_LIST } from '../../api/src/sessions.js';
import { MFA_PERMISSIONS, rolesNeedingMfa } from '../lib/mfaRoles.js';

describe('roles that need MFA in the users page', () => {
  it('uses the same permission list as the API', () => {
    expect([...MFA_PERMISSIONS]).toEqual([...API_LIST]);
  });

  it('names the chosen roles that need MFA', () => {
    const roles = [
      { id: 1, code: 'operator', name: 'Gas Monitoring Operator', permissions: ['alarm.ack'] },
      { id: 2, code: 'safety_mgr', name: 'Safety Manager', permissions: ['alarm.ack', 'change.approve'] },
      { id: 3, code: 'sys_admin', name: 'System Administrator', permissions: ['user.manage'] },
    ];
    expect(rolesNeedingMfa(roles, ['operator'])).toEqual([]);
    expect(rolesNeedingMfa(roles, ['operator', 'sys_admin', 'safety_mgr'])).toEqual(['Safety Manager', 'System Administrator']);
  });
});
