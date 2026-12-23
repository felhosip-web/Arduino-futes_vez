import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server as SocketIOServer } from 'socket.io';
import { HeatingMqttBridge } from '../server/mqttBridge.ts';
import { createHeatingRouter } from '../server/heatingRoutes.ts';
import {
  DEFAULT_ALARM_CONFIG,
  DEFAULT_HEARTBEAT_CONFIG,
  DEFAULT_PUMP_CONFIG,
  buildSingleOutputCommand,
  validateResolvedHeatingCommand,
} from '../server/validation.ts';
import type { HeatingCommand, HeatingStatusPayload, StoredDeviceState } from '../server/types.ts';

const DEVICE_ID = 'esp32-01';

function makeFakeIo(): SocketIOServer {
  return { emit: () => true } as unknown as SocketIOServer;
}

function makeStatus(overrides: Partial<HeatingStatusPayload> = {}): HeatingStatusPayload {
  return {
    currentTemp: 22.1,
    targetTemp: 21.0,
    heatingOn: false,
    mode: 'auto',
    online: true,
    homersekletek: { eloremeno: 45.2, visszatero: 39.8, kazan: 62.4, kulteri: -2.3 },
    kimenetek: {
      szivattyu: true,
      led_zold: true,
      led_piros: false,
      tartalek1: false,
      tartalek2: false,
      tartalek3: false,
      tartalek4: false,
      tartalek5: false,
    },
    kazan_status: [],
    pumpConfig: { ...DEFAULT_PUMP_CONFIG },
    pumpState: 'futes',
    pumpOn: true,
    relayFeedbackOn: true,
    relayFault: false,
    pumpControl: 'AUTO',
    serviceMode: false,
    alarmConfig: { ...DEFAULT_ALARM_CONFIG },
    safety: { safetyOverheatTemp: 95 },
    alarmState: { active: false, reason: 'none' },
    heartbeat: { ...DEFAULT_HEARTBEAT_CONFIG },
    nrf24_ok: true,
    nrf24Ok: true,
    error: null,
    ...overrides,
  };
}

function makeDeviceState(overrides: Partial<StoredDeviceState> = {}): StoredDeviceState {
  const status = makeStatus();
  return {
    id: DEVICE_ID,
    lastStatus: status,
    status,
    lastCommand: null,
    lastCommandAt: null,
    lastStatusAt: Date.now() - 1000,
    lastTelemetryAt: Date.now() - 500,
    lastUpdatedAt: Date.now(),
    alarmConfig: { ...DEFAULT_ALARM_CONFIG },
    alarmState: { active: false, reason: 'none' },
    heartbeat: { ...DEFAULT_HEARTBEAT_CONFIG },
    ...overrides,
  };
}

interface PublishedWireCommand extends HeatingCommand {
  cmdId: string;
  cmdSeq: number;
}

function makeQueue<T>() {
  const items: T[] = [];
  const waiters: Array<(item: T) => void> = [];
  return {
    push(item: T): void {
      const waiter = waiters.shift();
      if (waiter) waiter(item);
      else items.push(item);
    },
    async next(): Promise<T> {
      if (items.length > 0) return items.shift() as T;
      return new Promise<T>((resolve) => waiters.push(resolve));
    },
    get size(): number {
      return items.length;
    },
  };
}

interface Harness {
  bridge: HeatingMqttBridge;
  baseUrl: string;
  published: ReturnType<typeof makeQueue<{ topic: string; wire: PublishedWireCommand }>>;
  confirmCalls: Array<{ deviceId: string; cmdId: string }>;
  generateCmdIdCalls: number;
  post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
  sendAck(overrides?: {
    deviceId?: string;
    cmdId?: string;
    cmdSeq?: number;
    ok?: boolean;
    executedAt?: string;
  }): void;
  cleanup(): Promise<void>;
}

/**
 * Valódi HeatingMqttBridge + valódi Express router, kirágyazott MQTT klienssel.
 * A publish hívásból származó cmdId/cmdSeq kerül vissza az ACK-ba, így a tesztek
 * nem „simítják el” a parancs-/<->ACK szerződést.
 */
async function createHarness(state: StoredDeviceState = makeDeviceState()): Promise<Harness> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const bridge = new HeatingMqttBridge(makeFakeIo());
  const states = (bridge as unknown as { states: Map<string, StoredDeviceState> }).states;
  states.set(state.id, state);

  const published = makeQueue<{ topic: string; wire: PublishedWireCommand }>();
  const b = bridge as unknown as {
    connected: boolean;
    client: {
      publish: (
        topic: string,
        payload: string,
        options: unknown,
        cb: (err?: Error | null) => void
      ) => void;
      end: (force?: boolean) => void;
    };
    handleIncomingAckMessage: (deviceId: string, payload: Buffer) => void;
    pendingAcks: Map<string, unknown>;
  };
  b.connected = true;
  b.client = {
    publish: (topic, payload, _options, cb) => {
      published.push({ topic, wire: JSON.parse(payload) as PublishedWireCommand });
      cb(null);
    },
    end: () => {},
  };

  const confirmCalls: Array<{ deviceId: string; cmdId: string }> = [];
  const originalConfirm = bridge.confirmCommand.bind(bridge);
  bridge.confirmCommand = (deviceId: string, cmdId: string) => {
    confirmCalls.push({ deviceId, cmdId });
    originalConfirm(deviceId, cmdId);
  };

  let generateCmdIdCalls = 0;
  const originalGenerate = bridge.generateCmdId.bind(bridge);
  bridge.generateCmdId = () => {
    generateCmdIdCalls += 1;
    return originalGenerate();
  };

  const app = express();
  app.use(express.json());
  app.use('/api/heating', createHeatingRouter(bridge, { host: '127.0.0.1', apiKey: '' }));
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  const sendAck: Harness['sendAck'] = (overrides = {}) => {
    const deviceId = overrides.deviceId ?? state.id;
    const payload = {
      cmdId: overrides.cmdId,
      cmdSeq: overrides.cmdSeq,
      ok: overrides.ok ?? true,
      executedAt: overrides.executedAt ?? '2026-01-01T00:00:00.000Z',
    };
    b.handleIncomingAckMessage(deviceId, Buffer.from(JSON.stringify(payload)));
  };

  const cleanup = async () => {
    bridge.disconnect(); // clears all pending ACK timers, no real socket to close
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.removeListener('unhandledRejection', onUnhandled);
    assert.deepEqual(unhandled, [], 'nesem kezeletlen Promise elutasítás a teszt végén');
  };

  return {
    bridge,
    baseUrl,
    published,
    confirmCalls,
    get generateCmdIdCalls() {
      return generateCmdIdCalls;
    },
    post,
    sendAck,
    cleanup,
  };
}

test('1) Mutex ütközés: két párhuzamos POST ugyanarra a deviceId-re sorosodik, nem írja felül a pending ACK-t/cmdSeq-et', async () => {
  const h = await createHarness();
  try {
    const p1 = h.post('/api/heating/esp32-01/command', { targetTemp: 21 });
    const first = await h.published.next();
    const pendingMap = (h.bridge as unknown as {
      pendingAcks: Map<string, { deviceId?: string; cmdSeq?: number }>;
    }).pendingAcks;

    assert.equal(pendingMap.size, 1);
    assert.equal(pendingMap.get(first.wire.cmdId)?.deviceId, DEVICE_ID);
    assert.equal(pendingMap.get(first.wire.cmdId)?.cmdSeq, first.wire.cmdSeq);

    // Második POST indul az első ACK előtt
    const p2 = h.post('/api/heating/esp32-01/command', { targetTemp: 22 });
    await new Promise((resolve) => setTimeout(resolve, 60)); // elegendő a lock-sorba álláshoz

    // A második nem generálhatott cmdId-t, nem publisholt, nem hozott létre második pending ACK-t
    assert.equal(h.generateCmdIdCalls, 1);
    assert.equal(h.published.size, 0);
    assert.equal(pendingMap.size, 1);
    assert.equal(h.confirmCalls.length, 0);

    // Első ACK lezárása
    h.sendAck({ cmdId: first.wire.cmdId, cmdSeq: first.wire.cmdSeq });
    const r1 = await p1;
    assert.equal(r1.status, 200);
    assert.equal(r1.body.acked, true);
    assert.equal(r1.body.cmdId, first.wire.cmdId);

    // Csak most indulhat a második parancs, friss cmdId + cmdSeq nélkül felülírás
    const second = await h.published.next();
    assert.notEqual(second.wire.cmdId, first.wire.cmdId);
    assert.equal(second.wire.cmdSeq, first.wire.cmdSeq + 1);
    assert.equal(pendingMap.size, 1);
    assert.equal(pendingMap.get(second.wire.cmdId)?.cmdSeq, second.wire.cmdSeq);

    h.sendAck({ cmdId: second.wire.cmdId, cmdSeq: second.wire.cmdSeq });
    const r2 = await p2;
    assert.equal(r2.status, 200);
    assert.equal(r2.body.cmdId, second.wire.cmdId);
    assert.deepEqual(h.confirmCalls, [
      { deviceId: DEVICE_ID, cmdId: first.wire.cmdId },
      { deviceId: DEVICE_ID, cmdId: second.wire.cmdId },
    ]);
  } finally {
    await h.cleanup();
  }
});

test('2) ACK timeout (3000 ms): 504 válasz, confirmCommand NEM fut, lastCommand nem frissül', async () => {
  const h = await createHarness();
  try {
    const p = h.post('/api/heating/esp32-01/command', { targetTemp: 21 });
    const sent = await h.published.next();
    // Szándékosan NEM küldünk ACK-t: a produkciós router 3000 ms-ot vár.
    const res = await p;
    assert.equal(res.status, 504);
    assert.equal(res.body.acked, false);
    assert.equal(res.body.cmdId, sent.wire.cmdId);
    assert.equal(res.body.reason, 'ACK_TIMEOUT');

    assert.deepEqual(h.confirmCalls, []);
    const stored = h.bridge.getDeviceState(DEVICE_ID);
    assert.equal(stored?.lastCommand, null);
    assert.equal(stored?.lastCommandAt, null);
  } finally {
    await h.cleanup();
  }
});

test('2b) Bridge-szintű rövid ACK timeout: ACK_TIMEOUT eredmény, pending törlődik', async () => {
  const bridge = new HeatingMqttBridge(makeFakeIo());
  try {
    const meta = bridge.generateCmdId();
    const waiter = bridge.createCommandAckWaiter(meta.cmdId, 20, DEVICE_ID, meta.cmdSeq);
    const ack = await waiter.promise;
    assert.equal(ack.acked, false);
    assert.equal(ack.cmdId, meta.cmdId);
    assert.equal(ack.reason, 'ACK_TIMEOUT');
    assert.equal(
      (bridge as unknown as { pendingAcks: Map<string, unknown> }).pendingAcks.has(meta.cmdId),
      false
    );
  } finally {
    bridge.disconnect();
  }
});

test('3) deviceId mismatch: más eszköz ACK-ja nem oldja fel a várakozót, confirmCommand nem fut', async () => {
  const h = await createHarness();
  try {
    const p = h.post('/api/heating/esp32-01/command', { targetTemp: 21 });
    const sent = await h.published.next();

    h.sendAck({ deviceId: 'masik-esp', cmdId: sent.wire.cmdId, cmdSeq: sent.wire.cmdSeq, ok: true });

    const pending = (h.bridge as unknown as {
      pendingAcks: Map<string, { deviceId?: string; cmdSeq?: number }>;
    }).pendingAcks;
    assert.equal(pending.has(sent.wire.cmdId), true, 'a várakozó ACK nem oldódhat fel rossz deviceId-vel');
    assert.deepEqual(h.confirmCalls, []);
    assert.equal(h.bridge.getDeviceState(DEVICE_ID)?.lastCommand, null);

    // Helyes eszközről küldött ACK várakoztatása bizonyítja, hogy a pending még él
    h.sendAck({ cmdId: sent.wire.cmdId, cmdSeq: sent.wire.cmdSeq, ok: true });
    const res = await p;
    assert.equal(res.status, 200);
    assert.equal(res.body.acked, true);
    assert.deepEqual(h.confirmCalls, [{ deviceId: DEVICE_ID, cmdId: sent.wire.cmdId }]);
  } finally {
    await h.cleanup();
  }
});

test('4) cmdSeq mismatch: azonos deviceId, eltérő cmdSeq ACK-ja nem fogadható el', async () => {
  const h = await createHarness();
  try {
    const p = h.post('/api/heating/esp32-01/command', { targetTemp: 21 });
    const sent = await h.published.next();

    h.sendAck({
      deviceId: DEVICE_ID,
      cmdId: sent.wire.cmdId,
      cmdSeq: sent.wire.cmdSeq + 1,
      ok: true,
    });

    const pending = (h.bridge as unknown as {
      pendingAcks: Map<string, { deviceId?: string; cmdSeq?: number }>;
    }).pendingAcks;
    assert.equal(pending.has(sent.wire.cmdId), true, 'a várakozó ACK nem oldódhat fel rossz cmdSeq-vel');
    assert.deepEqual(h.confirmCalls, []);
    assert.equal(h.bridge.getDeviceState(DEVICE_ID)?.lastCommand, null);

    h.sendAck({ cmdId: sent.wire.cmdId, cmdSeq: sent.wire.cmdSeq, ok: true });
    const res = await p;
    assert.equal(res.status, 200);
    assert.deepEqual(h.confirmCalls, [{ deviceId: DEVICE_ID, cmdId: sent.wire.cmdId }]);
  } finally {
    await h.cleanup();
  }
});

test('5) Sikeres ACK + confirmCommand: csak érvényes deviceId+cmdSeq után frissül a lastCommand', async () => {
  const h = await createHarness();
  try {
    const p = h.post('/api/heating/esp32-01/command', { targetTemp: 21 });
    const sent = await h.published.next();

    // Publish után, ACK előtt a bázis még nem frissül
    assert.deepEqual(h.confirmCalls, []);
    assert.equal(h.bridge.getDeviceState(DEVICE_ID)?.lastCommand, null);
    assert.equal(h.bridge.getDeviceState(DEVICE_ID)?.lastCommandAt, null);

    h.sendAck({
      deviceId: DEVICE_ID,
      cmdId: sent.wire.cmdId,
      cmdSeq: sent.wire.cmdSeq,
      ok: true,
      executedAt: '2026-01-01T00:00:00.000Z',
    });
    const res = await p;
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.acked, true);
    assert.equal(res.body.cmdId, sent.wire.cmdId);
    assert.deepEqual(h.confirmCalls, [{ deviceId: DEVICE_ID, cmdId: sent.wire.cmdId }]);

    const stored = h.bridge.getDeviceState(DEVICE_ID);
    assert.equal(stored?.lastCommand?.targetTemp, 21);
    assert.equal(typeof stored?.lastCommandAt, 'number');
    assert.equal(
      (h.bridge as unknown as { pendingAcks: Map<string, unknown> }).pendingAcks.size,
      0
    );
  } finally {
    await h.cleanup();
  }
});

test('6) disconnect() közbeni pending ACK: determinisztikus reject, nem lóg timer / unhandledRejection', async () => {
  const bridge = new HeatingMqttBridge(makeFakeIo());
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const b = bridge as unknown as {
      connected: boolean;
      client: { end: (force?: boolean) => void };
      pendingAcks: Map<string, unknown>;
    };
    b.connected = true;
    b.client = { end: () => {} };

    const meta = bridge.generateCmdId();
    const waiter = bridge.createCommandAckWaiter(meta.cmdId, 5000, DEVICE_ID, meta.cmdSeq);
    assert.equal(b.pendingAcks.size, 1);

    bridge.disconnect();

    await assert.rejects(waiter.promise, (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /leáll|megszakadt/i);
      return true;
    });
    assert.equal(b.pendingAcks.size, 0);
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('7) Hibás örökölt/resolved bázis: validateResolvedHeatingCommand/buildSingleOutputCommand elutasít -> 400, confirmCommand nem fut', async () => {
  const invalidBase = makeDeviceState({
    lastStatus: makeStatus({ targetTemp: 99 as unknown as number }), // 10..30 °C tartományon kívül
  });

  const resolved = validateResolvedHeatingCommand({
    targetTemp: invalidBase.lastStatus!.targetTemp,
    mode: invalidBase.lastStatus!.mode,
    manualHeating: false,
    kimenetek: invalidBase.lastStatus!.kimenetek,
    pumpConfig: invalidBase.lastStatus!.pumpConfig,
    alarmConfig: invalidBase.lastStatus!.alarmConfig,
    heartbeat: invalidBase.lastStatus!.heartbeat,
  });
  assert.equal(resolved.ok, false);
  if (!resolved.ok) assert.match(resolved.error, /10 és 30/i);

  const built = buildSingleOutputCommand(invalidBase, { nev: 'szivattyu', ertek: false });
  assert.equal(built.ok, false);
  if (!built.ok) assert.match(built.error, /10 és 30/i);

  // Route szinten ugyanez: 400, sem publish, sem confirmCommand
  const h = await createHarness(invalidBase);
  try {
    const res = await h.post('/api/heating/esp32-01/kimenet', {
      nev: 'szivattyu',
      ertek: false,
    });
    assert.equal(res.status, 400);
    assert.deepEqual(h.confirmCalls, []);
    assert.equal(h.published.size, 0);
    assert.equal(h.bridge.getDeviceState(DEVICE_ID)?.lastCommand, null);
  } finally {
    await h.cleanup();
  }
});
