import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { getAlarms } from './api';
import { useAuth } from './auth';
import { applyAlarmEvent, isUnacked, soundFor, type AlarmEvent, type AlarmRow } from './display';
import { LiveConnection, type LinkState } from './live';
import { chime, setHorn } from './sound';

interface AlarmState {
  rows: ReadonlyMap<number, AlarmRow>;
  link: LinkState;
  reload: () => Promise<void>;
  /** Stops the horn until a new alarm arrives. Does not acknowledge anything. */
  silence: () => void;
  silenced: boolean;
  /** Push notifications for this user that arrived while the page was open (newest first). */
  notices: Notice[];
  dismissNotice: (id: number) => void;
}

export interface Notice {
  id: number;
  alarmId: number | null;
  incidentId?: number | null;
  subject: string;
  body: string;
  ts: number;
}

const AlarmContext = createContext<AlarmState | undefined>(undefined);

/** One alarm feed for the whole app, so the horn and counts work on every screen. */
export function AlarmProvider({ children }: { children: ReactNode }) {
  const { me, can } = useAuth();
  const [rows, setRows] = useState<ReadonlyMap<number, AlarmRow>>(new Map());
  const [link, setLink] = useState<LinkState>('closed');
  const [silencedIds, setSilencedIds] = useState<ReadonlySet<number>>(new Set());
  const [notices, setNotices] = useState<Notice[]>([]);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const allowed = me !== null && can('alarm.view', 'alarm.view_own');

  const reload = useCallback(async () => {
    const r = await getAlarms('open');
    setRows(new Map(r.alarms.map((a) => [a.ruleId, a])));
  }, []);

  useEffect(() => {
    if (!allowed) return;
    const conn = new LiveConnection(['alarms'], {
      onOpen: () => void reload().catch(() => {}),
      onState: setLink,
      onMessage: (m) => {
        if (m.type === 'notification') {
          const n = m.notification as Notice;
          // Keep the last few; one notice per ID even if the server sends it twice.
          setNotices((cur) => [n, ...cur.filter((x) => x.id !== n.id)].slice(0, 5));
          return;
        }
        if (!m.type.startsWith('alarm.')) return;
        const e = m.alarm as AlarmEvent;
        setRows((cur) => applyAlarmEvent(cur, e));
        if (m.type === 'alarm.created') {
          // A new alarm always sounds, even if the operator silenced an earlier alarm of the same rule.
          setSilencedIds((cur) => (cur.has(e.ruleId) ? new Set([...cur].filter((id) => id !== e.ruleId)) : cur));
          if (e.priority === 'MEDIUM') chime();
        }
        // A new alarm may not be stored yet; fetch its ID and details shortly.
        if (e.alarmId === null || m.type === 'alarm.created') {
          if (reloadTimer.current !== undefined) clearTimeout(reloadTimer.current);
          reloadTimer.current = setTimeout(() => void reload().catch(() => {}), 1500);
        }
      },
    });
    return () => {
      conn.close();
      if (reloadTimer.current !== undefined) clearTimeout(reloadTimer.current);
      setHorn(false);
      setRows(new Map());
    };
  }, [allowed, reload]);

  useEffect(() => {
    setHorn(soundFor(rows.values(), silencedIds) === 'repeat');
  }, [rows, silencedIds]);

  useEffect(() => () => setHorn(false), []);

  const silence = useCallback(() => {
    setSilencedIds(new Set([...rows.values()].filter((r) => isUnacked(r.state)).map((r) => r.ruleId)));
  }, [rows]);

  const silenced = soundFor(rows.values(), new Set()) === 'repeat' && soundFor(rows.values(), silencedIds) === 'none';

  const dismissNotice = useCallback((id: number) => setNotices((cur) => cur.filter((n) => n.id !== id)), []);

  return <AlarmContext.Provider value={{ rows, link, reload, silence, silenced, notices, dismissNotice }}>{children}</AlarmContext.Provider>;
}

export function useAlarms(): AlarmState {
  const a = useContext(AlarmContext);
  if (a === undefined) throw new Error('useAlarms outside AlarmProvider');
  return a;
}
