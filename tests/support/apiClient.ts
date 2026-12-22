import fetch from 'node-fetch';

/** Minimal browser stand-in for API tests: keeps the session cookie and sends the CSRF header. */
export class ApiClient {
  cookie: string | undefined;
  csrf: string | undefined;
  constructor(readonly base: string) {}

  async req(method: string, path: string, body?: unknown): Promise<{ status: number; body: any; headers: Record<string, string>; text: string }> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.cookie !== undefined) headers.cookie = this.cookie;
    if (this.csrf !== undefined && method !== 'GET') headers['x-csrf-token'] = this.csrf;
    const res = await fetch(`${this.base}/api/v1${path}`, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) });
    for (const c of res.headers.raw()['set-cookie'] ?? []) {
      const pair = c.split(';')[0] as string;
      this.cookie = pair.endsWith('=') ? undefined : pair;
    }
    const text = await res.text();
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => (out[k] = v));
    let parsed: unknown = null;
    if (text !== '' && (out['content-type'] ?? '').includes('json')) parsed = JSON.parse(text);
    return { status: res.status, body: parsed, headers: out, text };
  }

  async login(username: string, password: string) {
    const r = await this.req('POST', '/auth/login', { username, password });
    if (r.status === 200) this.csrf = r.body.csrfToken as string;
    return r;
  }
}
