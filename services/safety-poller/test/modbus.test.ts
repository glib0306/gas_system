import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { FakeModbusServer } from '../../../tests/support/modbusServer.js';
import { ModbusError, ModbusTcpClient, parseModbusEndpoint } from '../src/modbus.js';
import { ModbusSource } from '../src/runtime.js';
import { parseAddress } from '../src/points.js';

describe('parseModbusEndpoint', () => {
  it('reads host, port and unit ID', () => {
    expect(parseModbusEndpoint('modbus://10.1.40.5:1502/7')).toEqual({ host: '10.1.40.5', port: 1502, unitId: 7 });
    expect(parseModbusEndpoint('modbus+tcp://fgc1')).toEqual({ host: 'fgc1', port: 502, unitId: 1 });
    expect(() => parseModbusEndpoint('opc.tcp://fgc1:4840')).toThrow('not a Modbus TCP endpoint');
    expect(() => parseModbusEndpoint('modbus://fgc1/300')).toThrow('bad unit ID');
  });
});

describe('ModbusTcpClient', () => {
  let srv: FakeModbusServer;
  let client: ModbusTcpClient;

  beforeEach(async () => {
    srv = new FakeModbusServer();
    await srv.start();
    client = new ModbusTcpClient({ host: '127.0.0.1', port: srv.port, timeoutMs: 300 });
    await client.connect();
  });
  afterEach(async () => {
    client.close();
    await srv.stop();
  });

  it('reads all four tables', async () => {
    srv.coils.set(1, true);
    srv.discrete.set(9, true);
    srv.holding.set(0, 1234);
    srv.input.set(5, 0xffff);
    expect(await client.readCoils(0, 3)).toEqual([false, true, false]);
    expect(await client.readDiscreteInputs(0, 10)).toEqual([false, false, false, false, false, false, false, false, false, true]);
    expect(await client.readHoldingRegisters(0, 2)).toEqual([1234, 0]);
    expect(await client.readInputRegisters(5, 1)).toEqual([0xffff]);
  });

  it('keeps concurrent requests in order', async () => {
    srv.holding.set(0, 1).set(1, 2).set(2, 3);
    const r = await Promise.all([client.readHoldingRegisters(0, 1), client.readHoldingRegisters(1, 1), client.readHoldingRegisters(2, 1)]);
    expect(r).toEqual([[1], [2], [3]]);
  });

  it('reports Modbus exceptions', async () => {
    srv.size = 10;
    const err = await client.readHoldingRegisters(8, 5).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModbusError);
    expect(err).toMatchObject({ code: 'EXCEPTION', exceptionCode: 2 });
    expect((err as Error).message).toContain('illegal data address');
    // The connection is still usable.
    expect(await client.readHoldingRegisters(0, 1)).toEqual([0]);
  });

  it('times out and drops the connection, so a late reply cannot be mistaken for the next one', async () => {
    srv.silent = true;
    await expect(client.readInputRegisters(0, 1)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(client.connected).toBe(false);
    await expect(client.readInputRegisters(0, 1)).rejects.toMatchObject({ code: 'CLOSED' });
  });

  it('fails pending reads when the link drops', async () => {
    srv.silent = true;
    const p = client.readInputRegisters(0, 1);
    await srv.stop();
    await expect(p).rejects.toMatchObject({ code: 'CLOSED' });
  });

  it('refuses to send anything but a read', async () => {
    const request = (client as unknown as { request(fc: number, a: number, q: number): Promise<Buffer> }).request.bind(client);
    for (const fc of [5, 6, 15, 16, 22, 23]) await expect(request(fc, 0, 1)).rejects.toMatchObject({ code: 'NOT_A_READ' });
    expect(srv.requests).toBe(0);
    expect(srv.rejected).toEqual([]);
  });

  it('checks ranges before sending', async () => {
    await expect(client.readHoldingRegisters(0, 126)).rejects.toThrow(RangeError);
    await expect(client.readCoils(0, 2001)).rejects.toThrow(RangeError);
    await expect(client.readInputRegisters(65535, 2)).rejects.toThrow(RangeError);
    await expect(client.readInputRegisters(-1, 1)).rejects.toThrow(RangeError);
  });

  it('fails to connect to a closed port', async () => {
    const port = srv.port;
    await srv.stop();
    await expect(new ModbusTcpClient({ host: '127.0.0.1', port, timeoutMs: 300 }).connect()).rejects.toThrow();
  });
});

describe('ModbusSource', () => {
  it('reads points in grouped requests, and marks only the points of a failed read', async () => {
    const srv = new FakeModbusServer();
    await srv.start();
    srv.size = 50;
    srv.setFloat('input', 0, 12.5);
    srv.discrete.set(3, true);
    const src = new ModbusSource({ host: '127.0.0.1', port: srv.port, timeoutMs: 300 });
    await src.connect();
    try {
      const pts = [
        { channelId: 1, deviceId: 1, param: 'PV', address: parseAddress('ir:0:f32') },
        { channelId: 2, deviceId: 1, param: 'FLT', address: parseAddress('di:3') },
        { channelId: 3, deviceId: 1, param: 'DIAG', address: parseAddress('hr:60') },
      ];
      const r = await src.read(pts);
      expect(Object.fromEntries(r)).toEqual({ 1: { value: 12.5, ok: true }, 2: { value: 1, ok: true }, 3: { value: null, ok: false } });
      expect(srv.requests).toBe(3);
      await src.read(pts);
      expect(srv.requests).toBe(6);
    } finally {
      src.close();
      await srv.stop();
    }
  });
});
