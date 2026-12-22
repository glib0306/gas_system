import { createServer, type Server, type Socket } from 'net';
import type { AddressInfo } from 'net';

/**
 * A simulated safety controller communications module: a Modbus TCP server
 * that answers function codes 1-4 from memory. Any other function code gets
 * exception 1 and is recorded in `rejected`, so tests can show none was sent.
 */
export class FakeModbusServer {
  coils = new Map<number, boolean>();
  discrete = new Map<number, boolean>();
  holding = new Map<number, number>();
  input = new Map<number, number>();
  /** Highest valid address + 1 for every table; reads past it get exception 2. */
  size = 1000;
  /** When true, requests get no answer (for timeout tests). */
  silent = false;
  rejected: { fc: number; unitId: number }[] = [];
  requests = 0;
  private server: Server | undefined;
  private sockets = new Set<Socket>();
  port = 0;

  async start(port = 0): Promise<void> {
    this.server = createServer((s) => this.onConnection(s));
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(port, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  get endpoint(): string {
    return `modbus://127.0.0.1:${this.port}/1`;
  }

  /** Stops listening and drops every connection, like a lost link. */
  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = undefined;
  }

  setFloat(table: 'holding' | 'input', addr: number, v: number, wordSwap = false): void {
    const b = Buffer.alloc(4);
    b.writeFloatBE(v, 0);
    const hi = b.readUInt16BE(0);
    const lo = b.readUInt16BE(2);
    this[table].set(addr, wordSwap ? lo : hi);
    this[table].set(addr + 1, wordSwap ? hi : lo);
  }

  private onConnection(s: Socket): void {
    this.sockets.add(s);
    s.on('close', () => this.sockets.delete(s));
    s.on('error', () => {});
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 7 && buf.length >= 6 + buf.readUInt16BE(4)) {
        const len = buf.readUInt16BE(4);
        const frame = buf.subarray(0, 6 + len);
        buf = buf.subarray(6 + len);
        const reply = this.handle(frame);
        if (reply !== undefined && !this.silent) s.write(reply);
      }
    });
  }

  private handle(frame: Buffer): Buffer | undefined {
    this.requests++;
    const tid = frame.readUInt16BE(0);
    const unitId = frame.readUInt8(6);
    const fc = frame.readUInt8(7);
    const reply = (pdu: Buffer) => {
      const head = Buffer.alloc(7);
      head.writeUInt16BE(tid, 0);
      head.writeUInt16BE(0, 2);
      head.writeUInt16BE(pdu.length + 1, 4);
      head.writeUInt8(unitId, 6);
      return Buffer.concat([head, pdu]);
    };
    const exception = (code: number) => reply(Buffer.from([fc | 0x80, code]));
    if (fc < 1 || fc > 4) {
      this.rejected.push({ fc, unitId });
      return exception(1);
    }
    const start = frame.readUInt16BE(8);
    const qty = frame.readUInt16BE(10);
    if (start + qty > this.size) return exception(2);
    if (fc <= 2) {
      const map = fc === 1 ? this.coils : this.discrete;
      const bytes = Buffer.alloc(Math.ceil(qty / 8));
      for (let i = 0; i < qty; i++) if (map.get(start + i) === true) bytes[i >> 3] = (bytes[i >> 3] as number) | (1 << (i & 7));
      return reply(Buffer.concat([Buffer.from([fc, bytes.length]), bytes]));
    }
    const map = fc === 3 ? this.holding : this.input;
    const data = Buffer.alloc(qty * 2);
    for (let i = 0; i < qty; i++) data.writeUInt16BE((map.get(start + i) ?? 0) & 0xffff, i * 2);
    return reply(Buffer.concat([Buffer.from([fc, data.length]), data]));
  }
}
