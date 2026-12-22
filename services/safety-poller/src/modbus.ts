import { Socket } from 'net';

/**
 * Read-only Modbus TCP client for the safety controller link (HDD 4.2).
 *
 * Only function codes 1 to 4 exist in this client. FW-3 also drops every
 * other code (HDD 4.2, test 5), so a write needs two independent failures.
 */
export const READ_FUNCTION_CODES = [1, 2, 3, 4] as const;
export type ReadFunctionCode = (typeof READ_FUNCTION_CODES)[number];

export const MAX_REGISTERS = 125;
export const MAX_BITS = 2000;

export class ModbusError extends Error {
  constructor(
    readonly code: 'TIMEOUT' | 'EXCEPTION' | 'CLOSED' | 'PROTOCOL' | 'NOT_A_READ',
    message: string,
    readonly exceptionCode?: number,
  ) {
    super(message);
    this.name = 'ModbusError';
  }
}

const EXCEPTION_NAMES: Record<number, string> = {
  1: 'illegal function',
  2: 'illegal data address',
  3: 'illegal data value',
  4: 'server device failure',
  6: 'server device busy',
  10: 'gateway path unavailable',
  11: 'gateway target failed to respond',
};

export interface ModbusClientOptions {
  host: string;
  port?: number;
  unitId?: number;
  timeoutMs?: number;
}

/** Parses "modbus://host:port/unitId" (unit ID optional, default 1). */
export function parseModbusEndpoint(endpoint: string): ModbusClientOptions {
  const u = new URL(endpoint);
  if (u.protocol !== 'modbus:' && u.protocol !== 'modbus+tcp:') throw new Error(`not a Modbus TCP endpoint: ${endpoint}`);
  const unit = u.pathname.replace(/^\//, '');
  const unitId = unit === '' ? 1 : Number(unit);
  if (!Number.isInteger(unitId) || unitId < 0 || unitId > 255) throw new Error(`bad unit ID in ${endpoint}`);
  return { host: u.hostname, port: u.port === '' ? 502 : Number(u.port), unitId };
}

interface Pending {
  tid: number;
  fc: number;
  resolve: (pdu: Buffer) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class ModbusTcpClient {
  private socket: Socket | undefined;
  private buf = Buffer.alloc(0);
  private tid = 0;
  private pending: Pending | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly port: number;
  private readonly unitId: number;
  private readonly timeoutMs: number;

  constructor(private readonly opts: ModbusClientOptions) {
    this.port = opts.port ?? 502;
    this.unitId = opts.unitId ?? 1;
    this.timeoutMs = opts.timeoutMs ?? 1000;
  }

  get connected(): boolean {
    return this.socket !== undefined && !this.socket.destroyed;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const s = new Socket();
      s.setNoDelay(true);
      const timer = setTimeout(() => {
        s.destroy();
        reject(new ModbusError('TIMEOUT', `connect to ${this.opts.host}:${this.port} timed out`));
      }, this.timeoutMs);
      s.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      s.connect(this.port, this.opts.host, () => {
        clearTimeout(timer);
        s.removeAllListeners('error');
        s.on('error', () => this.fail(new ModbusError('CLOSED', 'connection error')));
        s.on('close', () => this.fail(new ModbusError('CLOSED', 'connection closed')));
        s.on('data', (d) => this.onData(d));
        this.socket = s;
        this.buf = Buffer.alloc(0);
        resolve();
      });
    });
  }

  close(): void {
    this.socket?.destroy();
    this.socket = undefined;
  }

  readCoils(address: number, quantity: number): Promise<boolean[]> {
    return this.readBits(1, address, quantity);
  }

  readDiscreteInputs(address: number, quantity: number): Promise<boolean[]> {
    return this.readBits(2, address, quantity);
  }

  readHoldingRegisters(address: number, quantity: number): Promise<number[]> {
    return this.readRegisters(3, address, quantity);
  }

  readInputRegisters(address: number, quantity: number): Promise<number[]> {
    return this.readRegisters(4, address, quantity);
  }

  private async readBits(fc: 1 | 2, address: number, quantity: number): Promise<boolean[]> {
    checkRange(address, quantity, MAX_BITS);
    const pdu = await this.request(fc, address, quantity);
    const bytes = pdu[1] as number;
    if (bytes !== Math.ceil(quantity / 8) || pdu.length !== 2 + bytes) throw new ModbusError('PROTOCOL', 'wrong byte count in bit response');
    const out: boolean[] = [];
    for (let i = 0; i < quantity; i++) out.push((((pdu[2 + (i >> 3)] as number) >> (i & 7)) & 1) === 1);
    return out;
  }

  private async readRegisters(fc: 3 | 4, address: number, quantity: number): Promise<number[]> {
    checkRange(address, quantity, MAX_REGISTERS);
    const pdu = await this.request(fc, address, quantity);
    const bytes = pdu[1] as number;
    if (bytes !== quantity * 2 || pdu.length !== 2 + bytes) throw new ModbusError('PROTOCOL', 'wrong byte count in register response');
    const out: number[] = [];
    for (let i = 0; i < quantity; i++) out.push(pdu.readUInt16BE(2 + i * 2));
    return out;
  }

  /** Sends one request. Requests are sent one at a time. */
  private request(fc: number, address: number, quantity: number): Promise<Buffer> {
    // The one place a frame is built, so the one place to refuse anything but a read.
    if (!(READ_FUNCTION_CODES as readonly number[]).includes(fc)) {
      return Promise.reject(new ModbusError('NOT_A_READ', `function code ${fc} is not a read; this client only reads`));
    }
    const run = () =>
      new Promise<Buffer>((resolve, reject) => {
        if (this.socket === undefined || this.socket.destroyed) {
          reject(new ModbusError('CLOSED', 'not connected'));
          return;
        }
        this.tid = (this.tid + 1) & 0xffff;
        const frame = Buffer.alloc(12);
        frame.writeUInt16BE(this.tid, 0);
        frame.writeUInt16BE(0, 2); // protocol ID
        frame.writeUInt16BE(6, 4); // length: unit ID + 5-byte PDU
        frame.writeUInt8(this.unitId, 6);
        frame.writeUInt8(fc, 7);
        frame.writeUInt16BE(address, 8);
        frame.writeUInt16BE(quantity, 10);
        const timer = setTimeout(() => {
          this.pending = undefined;
          // A late answer would be read as the reply to the next request, so drop the connection.
          this.close();
          reject(new ModbusError('TIMEOUT', `no answer to function ${fc} at ${address} within ${this.timeoutMs} ms`));
        }, this.timeoutMs);
        this.pending = { tid: this.tid, fc, resolve, reject, timer };
        this.socket.write(frame);
      });
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  private onData(d: Buffer): void {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 7) {
      const len = this.buf.readUInt16BE(4);
      if (len < 2 || len > 254) return this.fail(new ModbusError('PROTOCOL', `bad MBAP length ${len}`));
      if (this.buf.length < 6 + len) return;
      const tid = this.buf.readUInt16BE(0);
      const pdu = this.buf.subarray(7, 6 + len);
      this.buf = this.buf.subarray(6 + len);
      const p = this.pending;
      if (p === undefined || p.tid !== tid) continue; // Stale or unexpected reply.
      clearTimeout(p.timer);
      this.pending = undefined;
      const fc = pdu[0] as number;
      if (fc === (p.fc | 0x80)) {
        const code = pdu[1] as number;
        p.reject(new ModbusError('EXCEPTION', `exception ${code} (${EXCEPTION_NAMES[code] ?? 'unknown'}) for function ${p.fc}`, code));
      } else if (fc !== p.fc) {
        p.reject(new ModbusError('PROTOCOL', `reply function ${fc} does not match request ${p.fc}`));
      } else {
        p.resolve(Buffer.from(pdu));
      }
    }
  }

  private fail(err: ModbusError): void {
    const p = this.pending;
    this.pending = undefined;
    if (p !== undefined) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.socket?.destroy();
    this.socket = undefined;
  }
}

function checkRange(address: number, quantity: number, max: number): void {
  if (!Number.isInteger(address) || address < 0 || address > 0xffff) throw new RangeError(`address ${address} out of range`);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > max || address + quantity > 0x10000) throw new RangeError(`quantity ${quantity} out of range`);
}
