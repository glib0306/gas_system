import { createTransport, type Transporter } from 'nodemailer';
import type { MqttClient } from 'mqtt';
import { publishAsync, topics } from '@igpms/shared';

/*
 * Delivery over the site's own channels (HRS 12.4): a local mail server and
 * on-premises push. Push goes on the MQTT notify topic for the user; the API
 * service passes it to that user's open browser sessions. Paging and SMS
 * gateways are not built yet (no site has chosen one).
 */

export interface PushMessage {
  id: number;
  alarmId: number | null;
  incidentId?: number | null;
  subject: string;
  body: string;
  ts: number;
}

export interface Senders {
  /** Undefined when no mail server is configured; mail notifications then fail with that reason. */
  mail?: (to: string, subject: string, body: string) => Promise<void>;
  push: (username: string, msg: PushMessage) => Promise<void>;
}

export interface SmtpOptions {
  /** smtp://host:25 or smtps://host:465. */
  url: string;
  from: string;
  /** Refuse to send without STARTTLS on smtp:// (default true). */
  requireTls?: boolean;
  ca?: Buffer;
  user?: string;
  password?: string;
}

export function smtpSender(o: SmtpOptions): { send: NonNullable<Senders['mail']>; close(): void; transporter: Transporter } {
  const u = new URL(o.url);
  if (u.protocol !== 'smtp:' && u.protocol !== 'smtps:') throw new Error('IGPMS_SMTP_URL must start with smtp:// or smtps://');
  const secure = u.protocol === 'smtps:';
  const transporter = createTransport({
    host: u.hostname,
    port: u.port === '' ? (secure ? 465 : 25) : Number(u.port),
    secure,
    requireTLS: !secure && o.requireTls !== false,
    ignoreTLS: !secure && o.requireTls === false,
    tls: { rejectUnauthorized: true, ...(o.ca !== undefined && { ca: o.ca }) },
    ...(o.user !== undefined && { auth: { user: o.user, pass: o.password ?? '' } }),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return {
    transporter,
    send: async (to, subject, body) => {
      await transporter.sendMail({ from: o.from, to, subject, text: body });
    },
    close: () => transporter.close(),
  };
}

export function mqttPush(client: MqttClient, site: string): Senders['push'] {
  const t = topics(site);
  return (username, msg) => publishAsync(client, t.notify(username), JSON.stringify(msg), { qos: 1 });
}
