import { createServer, type AddressInfo, type Socket } from 'net';

export interface ReceivedMail {
  from: string;
  to: string[];
  data: string;
}

/**
 * A tiny SMTP server for tests (RFC 5321 subset, no TLS). It stores every
 * message, or answers 451 to every message while `fail` is set.
 */
export async function startSmtp(): Promise<{ url: string; port: number; mails: ReceivedMail[]; fail: boolean; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const state = { mails: [] as ReceivedMail[], fail: false };
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.setEncoding('utf8');
    let buf = '';
    let inData = false;
    let mail: ReceivedMail = { from: '', to: [], data: '' };
    const reply = (line: string) => sock.write(`${line}\r\n`);
    reply('220 test-smtp ready');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          mail.data = buf.slice(0, end);
          buf = buf.slice(end + 5);
          inData = false;
          if (state.fail) reply('451 try again later');
          else {
            state.mails.push(mail);
            reply('250 queued');
          }
          mail = { from: '', to: [], data: '' };
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250-test-smtp\r\n250 8BITMIME\r\n');
        else if (cmd === 'MAIL') {
          mail.from = line.slice(10).replace(/[<>]/g, '').trim();
          reply('250 ok');
        } else if (cmd === 'RCPT') {
          mail.to.push(line.slice(8).replace(/[<>]/g, '').trim());
          reply('250 ok');
        } else if (cmd === 'DATA') {
          inData = true;
          reply('354 go ahead');
        } else if (cmd === 'RSET' || cmd === 'NOOP') reply('250 ok');
        else if (cmd === 'QUIT') {
          reply('221 bye');
          sock.end();
        } else reply('502 not implemented');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `smtp://127.0.0.1:${port}`,
    port,
    get mails() {
      return state.mails;
    },
    get fail() {
      return state.fail;
    },
    set fail(v: boolean) {
      state.fail = v;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
