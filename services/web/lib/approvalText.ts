/* Every kind of two-person change in one list (SDD 7.3). */

export interface AnyChangeRequest {
  id: number;
  entity: string;
  entityId: string | null;
  action: string;
  payload: unknown;
  reason: string;
  requestedBy: { id: number; displayName: string };
  requestedAt: string;
  status: string;
  decisionNote: string | null;
}

export const ENTITY_LABEL: Record<string, string> = {
  alarm_rules: 'Alarm rule',
  ai_model_deployments: 'AI model',
  emergency_procedures: 'Emergency procedure',
  channel_fault_bands: 'Fault bands',
  role_permissions: 'Role permissions',
};

type Obj = Record<string, unknown>;
const o = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {});
const bandText = (b: unknown) => {
  const x = o(b);
  return `${String(x.band).replace(/_/g, ' ')} ${String(x.maLow)}-${String(x.maHigh)} mA`;
};

/** What the change does, in a few lines a second person can check before approving. */
export function describeChange(cr: AnyChangeRequest): string[] {
  const p = o(cr.payload);
  switch (cr.entity) {
    case 'alarm_rules': {
      const r = o(p.rule);
      return [`${cr.action === 'create' ? 'New rule' : `Change to rule ${cr.entityId ?? ''}`} on channel ${String(r.channelId)}: ${String(r.ruleType)} ${String(r.setpoint ?? '')} ${String(r.priority)}`, String(r.message ?? '')];
    }
    case 'ai_model_deployments':
      return p.kind === 'activate'
        ? [`Make model ${String(p.modelId)} active at confidence ${String(p.confidenceThreshold)}${p.replaces === null || p.replaces === undefined ? '' : `, replacing deployment ${String(p.replaces)}`}`]
        : [`Retire deployment ${String(p.deploymentId)}`];
    case 'emergency_procedures': {
      const s = o(p.spec);
      return [`${cr.action === 'create' ? 'New procedure' : `New version of ${String(s.code)} (now version ${String(p.baseVersion)})`}: ${String(s.code)} ${String(s.title)}${s.active === false ? ', withdrawn' : ''}`, String(s.body ?? '')];
    }
    case 'channel_fault_bands': {
      const before = Array.isArray(p.before) ? p.before : [];
      const after = Array.isArray(p.bands) ? p.bands : [];
      return [`Channel ${String(p.channelId)}`, `Now: ${before.length === 0 ? 'no bands' : before.map(bandText).join(', ')}`, `New: ${after.map(bandText).join(', ')}`];
    }
    case 'role_permissions': {
      const add = Array.isArray(p.add) ? (p.add as string[]) : [];
      const remove = Array.isArray(p.remove) ? (p.remove as string[]) : [];
      return [`Role ${String(p.roleCode ?? cr.entityId)}`, ...(add.length > 0 ? [`Add: ${add.join(', ')}`] : []), ...(remove.length > 0 ? [`Remove: ${remove.join(', ')}`] : [])];
    }
    default:
      return [JSON.stringify(cr.payload)];
  }
}

