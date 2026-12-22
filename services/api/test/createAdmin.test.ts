import { describe, expect, it } from '@jest/globals';
import { parseArgs } from '../src/tools/createAdmin.js';

describe('createAdmin arguments', () => {
  it('reads a create request', () => {
    expect(parseArgs(['--username', 'site.admin', '--display-name', ' Site Admin ', '--email', 'a@site.local', '--reason', 'Commissioning'])).toEqual({
      mode: 'create',
      username: 'site.admin',
      displayName: 'Site Admin',
      email: 'a@site.local',
      reason: 'Commissioning',
    });
  });

  it('reads a recovery, with or without a new password', () => {
    expect(parseArgs(['--recover', 'site.admin', '--reason', 'Lost phone 412'])).toEqual({ mode: 'recover', username: 'site.admin', newPassword: false, reason: 'Lost phone 412' });
    expect(parseArgs(['--recover', 'site.admin', '--new-password', '--reason', 'Forgotten password'])).toMatchObject({ newPassword: true });
  });

  it('refuses incomplete or mixed arguments, and never takes a password', () => {
    const bad: [string[], string][] = [
      [['--username', 'site.admin', '--display-name', 'A'], '--reason'],
      [['--username', 'Site Admin', '--display-name', 'A', '--reason', 'Commissioning'], '--username'],
      [['--username', 'site.admin', '--reason', 'Commissioning'], '--display-name'],
      [['--username', 'site.admin', '--display-name', 'A', '--email', 'nope', '--reason', 'Commissioning'], '--email'],
      [['--username', 'site.admin', '--display-name', 'A', '--password', 'secret secret 1', '--reason', 'Commissioning'], 'unexpected argument --password'],
      [['--recover', 'site.admin', '--username', 'x', '--reason', 'Lost phone'], '--recover takes only'],
      [['--username', 'site.admin', '--display-name', 'A', '--new-password', '--reason', 'Commissioning'], 'only goes with --recover'],
      [['--username', 'a', '--username', 'b', '--display-name', 'A', '--reason', 'Commissioning'], 'given twice'],
      [['--username', '--display-name', 'A', '--reason', 'Commissioning'], 'unexpected argument --username'],
    ];
    for (const [argv, msg] of bad) expect(() => parseArgs(argv)).toThrow(msg);
  });
});
