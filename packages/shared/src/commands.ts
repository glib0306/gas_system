/**
 * Operator actions sent from the API service to the alarm service, which
 * owns alarm state (SDD 5). Topic igpms/v1/<site>/alarm/cmd, reply on the
 * replyTo topic given in the command.
 */
export type AlarmCommand = {
  requestId: string;
  replyTo: string;
  ruleId: number;
  userId: number;
} & ({ op: 'ack'; comment?: string } | { op: 'reset' } | { op: 'shelve'; until: number; reason: string } | { op: 'unshelve' });

export interface AlarmCommandReply {
  requestId: string;
  ok: boolean;
  /** State after the action, when ok. */
  state?: string;
  error?: { code: string; message: string };
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

export function parseAlarmCommand(x: unknown): AlarmCommand | undefined {
  if (!isRecord(x)) return undefined;
  if (typeof x.requestId !== 'string' || typeof x.replyTo !== 'string') return undefined;
  if (!Number.isSafeInteger(x.ruleId) || !Number.isSafeInteger(x.userId)) return undefined;
  const base = { requestId: x.requestId, replyTo: x.replyTo, ruleId: x.ruleId as number, userId: x.userId as number };
  switch (x.op) {
    case 'ack':
      if (x.comment !== undefined && typeof x.comment !== 'string') return undefined;
      return x.comment === undefined ? { ...base, op: 'ack' } : { ...base, op: 'ack', comment: x.comment };
    case 'reset':
    case 'unshelve':
      return { ...base, op: x.op };
    case 'shelve':
      if (typeof x.until !== 'number' || typeof x.reason !== 'string') return undefined;
      return { ...base, op: 'shelve', until: x.until, reason: x.reason };
    default:
      return undefined;
  }
}
