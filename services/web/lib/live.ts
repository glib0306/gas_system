import { UNAUTHENTICATED_EVENT } from './api';

export type LinkState = 'connecting' | 'open' | 'closed';

export interface LiveMessage {
  type: string;
  [k: string]: unknown;
}

/**
 * WebSocket to the API service (SDD 7.4). Reconnects with a growing delay and
 * subscribes again. onOpen runs after every (re)connect, so screens reload
 * from REST before they trust the stream again.
 */
export class LiveConnection {
  private ws: WebSocket | undefined;
  private delay = 1000;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  state: LinkState = 'connecting';

  constructor(
    private readonly channels: string[],
    private readonly handlers: {
      onMessage: (m: LiveMessage) => void;
      onOpen?: () => void;
      onState?: (s: LinkState) => void;
    },
  ) {
    this.connect();
  }

  private setState(s: LinkState): void {
    this.state = s;
    this.handlers.onState?.(s);
  }

  private connect(): void {
    if (this.closed) return;
    this.setState('connecting');
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/api/v1/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.delay = 1000;
      ws.send(JSON.stringify({ op: 'subscribe', channels: this.channels }));
      this.setState('open');
      this.handlers.onOpen?.();
    };
    ws.onmessage = (ev) => {
      try {
        this.handlers.onMessage(JSON.parse(String(ev.data)) as LiveMessage);
      } catch {
        // Ignore a malformed message rather than stop the screen.
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.setState('closed');
      if (ev.code === 4401) {
        window.dispatchEvent(new Event(UNAUTHENTICATED_EVENT));
        return;
      }
      this.timer = setTimeout(() => this.connect(), this.delay);
      this.delay = Math.min(this.delay * 2, 10_000);
    };
  }

  close(): void {
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.ws?.close();
    this.ws = undefined;
  }
}

/**
 * Reloads a screen from REST shortly after an event whose type starts with
 * one of the prefixes, and after each (re)connect. Several events close
 * together cause one reload. Returns a function that stops it.
 */
export function reloadOnEvents(channels: string[], prefixes: string[], reload: () => void, delayMs = 300): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(reload, delayMs);
  };
  const conn = new LiveConnection(channels, {
    onMessage: (m) => {
      if (prefixes.some((p) => m.type.startsWith(p))) soon();
    },
    onOpen: soon,
  });
  return () => {
    if (timer !== undefined) clearTimeout(timer);
    conn.close();
  };
}
