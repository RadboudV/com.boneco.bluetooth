/*
 * Simulated W400 over a fake Homey BLE manager, to exercise pairing, login, keep-alive,
 * retries and timeouts of lib/connection.ts. Run with: npx tsx test/connection.test.ts
 */

import assert from 'assert/strict';
import crypto from 'crypto';
import {
  AuthRejectedError, BluetoothStepError, BonecoConnection, toDbm, BleAdvertisementLike, BleCharacteristicLike, BleManagerLike,
  BleServiceLike, TimeoutError,
} from '../lib/connection';
import { DeviceState, UUIDS, normalizeUuid } from '../lib/protocol';

const LEVEL_ZERO_KEY = Buffer.from('00000102010201020102010201020102', 'hex');

const FAST_TIMINGS = {
  stepTimeoutMs: 300,
  findTimeoutMs: 300,
  nonceTimeoutMs: 200,
  loginTimeoutMs: 500,
  loginServiceDeadlineMs: 300,
  pairingTimeoutMs: 1_000,
  idleDisconnectMs: 150,
  retryDelayMs: 20,
  connectTimeoutMs: 300,
  signalRefreshMs: 60_000,
};

function aesEcb(key: Buffer, block: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class FakeCharacteristic implements BleCharacteristicLike {
  value = Buffer.alloc(0);
  hang = false;
  /** The next N reads fail like Homey does with a GATT problem. */
  failingReads = 0;
  /** Throws to make a subscription fail (like Homey after the W400 dropped the link). */
  subscribeGuard?: () => void;
  private listener?: (data: Buffer) => void;
  onWrite?: (data: Buffer) => void;
  onSubscribe?: () => void;

  constructor(public uuid: string) {}

  read(): Promise<Buffer> {
    if (this.hang) return new Promise(() => undefined);
    if (this.failingReads > 0) {
      this.failingReads--;
      return Promise.reject(new Error('Operation failed with ATT error: 0x0e'));
    }
    return Promise.resolve(Buffer.from(this.value));
  }

  async write(data: Buffer): Promise<void> {
    this.value = Buffer.from(data);
    setImmediate(() => this.onWrite?.(data));
  }

  async subscribeToNotifications(callback: (data: Buffer) => void): Promise<void> {
    this.subscribeGuard?.();
    this.listener = callback;
    setImmediate(() => this.onSubscribe?.());
  }

  async unsubscribeFromNotifications(): Promise<void> { this.listener = undefined; }

  notify(data: Buffer): void { this.listener?.(data); }
}

/** Behaves like the W400 auth protocol. */
class FakeW400 {
  deviceKey = crypto.randomBytes(16);
  pairingMode = false;
  /** The next N connections never send a nonce (seen on real hardware). */
  silentConnections = 0;
  connections = 0;
  disconnects = 0;
  /** The next N logins are refused although the key is right (the irregular refusals seen on hardware). */
  refusedLogins = 0;
  /** Send a second nonce right after the first, like a W400 restarting the login. */
  doubleNonce = false;
  /** Deliver the same nonce twice, like Homey handing over one notification more than once. */
  repeatNonce = false;
  /** Keep sending new nonces, never accepting an answer. */
  endlessNonces = false;
  /** find() answers "Peripheral Not Found" while discover() still sees the W400. */
  findFails = false;
  /** Homey's peripheral offers discoverServices(filter); false = only full discovery. */
  targetedDiscovery = true;
  /** Homey's peripheral offers getService(uuid) (true single-service discovery). */
  supportsGetService = true;
  /** Times getService was called, for the test. */
  getServiceCalls = 0;
  /** Delay before getService resolves, to simulate the W400's slow first-GATT warm-up. */
  getServiceDelayMs = 0;
  /** Number of upcoming connections whose getService is slow (then fast), for the fail-fast test. */
  slowWarmupConnects = 0;
  private slowThisConnection = false;
  /** Duration of a full service discovery (the real W400 takes 3.7-5 s). */
  fullDiscoveryMs = 0;
  /** The W400 drops a connection that has not subscribed to the login within this time (real: about 5 s). */
  loginWindowMs: number | undefined;
  /** Number of scans (discover calls) made. */
  scans = 0;
  /** Scans return Homey's stored copy of the advertisement (rssi 0) instead of a fresh one. */
  storedScans = false;
  /** Homey's manager offers the advertisement-subscription API (the 'ble-advertisements' feature). */
  subscriptionSupported = false;
  private advertisementCallback: ((advertisement: BleAdvertisementLike) => void) | undefined;
  /** Times unsubscribeFromAdvertisements was called, for the test. */
  advertisementUnsubscribes = 0;

  /** Push one advertisement to a live subscription, as Homey would (used by the subscription test). */
  emitAdvertisement(pairing: boolean, rssi: number | string = '-67', uuid = 'peripheral-1'): void {
    this.advertisementCallback?.({
      uuid,
      address: 'aa:bb:cc:dd:ee:ff',
      localName: 'W400',
      rssi,
      manufacturerData: Buffer.from([0x99, 0x02, 66, 0, 0x34, 0x12, 0xE9, 0x07, 5, 17, pairing ? 1 : 0]),
      connect: async () => { throw new Error('a subscription advertisement is not connected directly'); },
    });
  }
  private connectedAt = 0;
  readonly auth = new FakeCharacteristic(UUIDS.characteristicAuth.toUpperCase());
  readonly authAndService = new FakeCharacteristic(normalizeUuid(UUIDS.characteristicAuthAndService));
  readonly state = new FakeCharacteristic(normalizeUuid(UUIDS.characteristicDeviceState));
  readonly info = new FakeCharacteristic(normalizeUuid(UUIDS.characteristicDeviceInfo));
  readonly name = new FakeCharacteristic(normalizeUuid(UUIDS.characteristicDeviceName));
  /** Device Information Service, with UUIDs in the long form some stacks report. */
  readonly firmwareRevision = new FakeCharacteristic('00002a26-0000-1000-8000-00805f9b34fb');
  readonly modelNumber = new FakeCharacteristic('2A24');
  private nonce = Buffer.alloc(20);
  private silentThisConnection = false;
  private disconnectListener?: () => void;

  constructor() {
    const stateBytes = Buffer.alloc(20);
    stateBytes[0] = (3 << 4) | (1 << 2) | 1; // fan 3, auto, humidifier
    stateBytes[2] = 50;
    this.state.value = stateBytes;
    const infoBytes = Buffer.alloc(19);
    infoBytes[0] = 2;
    infoBytes[2] = 20;
    infoBytes[3] = 41;
    this.info.value = infoBytes;
    this.name.value = Buffer.concat([Buffer.from('W400'), Buffer.alloc(4)]);
    this.firmwareRevision.value = Buffer.concat([Buffer.from('2.0.17'), Buffer.alloc(2)]);
    this.modelNumber.value = Buffer.from('BLE-W400');

    this.auth.onSubscribe = () => {
      if (this.silentThisConnection) return;
      this.nonce = Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(19)]);
      this.auth.notify(this.nonce);
      if (this.repeatNonce) this.auth.notify(this.nonce);
      if (this.doubleNonce) {
        this.nonce = Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(19)]);
        this.auth.notify(this.nonce);
      }
    };
    this.auth.onWrite = (data) => this.handleAuthWrite(data);
  }

  get openConnections(): number {
    return this.connections - this.disconnects;
  }

  /** Simulate the W400 dropping the link (out of range, phone app took over...). */
  dropLink(): void {
    this.disconnectListener?.();
  }

  private expected(level: number, key: Buffer): Buffer {
    const levelByte = level === 0 ? 15 : level;
    return aesEcb(key, Buffer.concat([this.nonce.subarray(2, 17), Buffer.from([levelByte])]));
  }

  private handleAuthWrite(data: Buffer): void {
    if (data[0] === 0x03 && data[1] === 0x00) {
      const valid = this.pairingMode && data.subarray(2, 18).equals(this.expected(0, LEVEL_ZERO_KEY));
      this.auth.notify(Buffer.from([0x04, 0x00, valid ? 0x02 : 0x01]));
    } else if (data[0] === 0x05) {
      this.auth.notify(Buffer.concat([Buffer.from([0x06, 0x00, 0x00]), this.deviceKey, Buffer.from([0x00])]));
    } else if (data[0] === 0x03 && data[1] === 0x01) {
      if (this.endlessNonces) {
        this.nonce = Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(19)]);
        this.auth.notify(this.nonce);
        return;
      }
      let valid = data.subarray(2, 18).equals(this.expected(1, this.deviceKey));
      if (this.doubleNonce && !valid) return; // an answer to the old nonce is ignored
      if (valid && this.refusedLogins > 0) {
        this.refusedLogins--;
        valid = false;
      }
      this.auth.notify(Buffer.from([0x04, valid ? 0x01 : 0x00, valid ? 0x02 : 0x01]));
    }
  }

  manager(): BleManagerLike {
    this.auth.subscribeGuard = () => {
      if (this.loginWindowMs !== undefined && Date.now() - this.connectedAt > this.loginWindowMs) {
        throw new Error('Peripheral Not Found: peripheral-1');
      }
    };
    const services: BleServiceLike[] = [
      { uuid: normalizeUuid(UUIDS.serviceAppAuth), characteristics: [this.auth, this.authAndService], discoverCharacteristics: async () => [] },
      { uuid: normalizeUuid(UUIDS.serviceDeviceState), characteristics: [this.state, this.info, this.name], discoverCharacteristics: async () => [] },
      { uuid: '180a', characteristics: [this.firmwareRevision, this.modelNumber], discoverCharacteristics: async () => [] },
    ];
    const advertisement: BleAdvertisementLike = {
      uuid: 'peripheral-1',
      address: 'aa:bb:cc:dd:ee:ff',
      localName: 'W400',
      rssi: 0,
      manufacturerData: Buffer.alloc(0),
      connect: async () => {
        this.connections++;
        this.connectedAt = Date.now();
        this.silentThisConnection = this.silentConnections > 0;
        if (this.silentConnections > 0) this.silentConnections--;
        this.slowThisConnection = this.slowWarmupConnects > 0;
        if (this.slowWarmupConnects > 0) this.slowWarmupConnects--;
        return {
          discoverAllServicesAndCharacteristics: async () => {
            await sleep(this.fullDiscoveryMs);
            return services;
          },
          discoverServices: this.targetedDiscovery
            ? async (filter?: string[]) => services.filter((service) => !filter || filter.includes(service.uuid))
            : undefined,
          getService: this.supportsGetService
            ? async (uuid: string) => {
              this.getServiceCalls++;
              if (this.slowThisConnection || this.getServiceDelayMs > 0) await sleep(this.slowThisConnection ? 500 : this.getServiceDelayMs);
              return services.find((service) => service.uuid === normalizeUuid(uuid));
            }
            : undefined,
          disconnect: async () => { this.disconnects++; },
          once: (_event: 'disconnect', listener: () => void) => { this.disconnectListener = listener; },
        };
      },
    };
    const advertise = () => {
      advertisement.manufacturerData = Buffer.from(
        [0x99, 0x02, 66, 0, 0x34, 0x12, 0xE9, 0x07, 5, 17, this.pairingMode ? 1 : 0],
      );
      return advertisement;
    };
    return {
      // Like Homey: a scan reports the RSSI, find() returns the advertisement with rssi 0.
      discover: async () => {
        this.scans++;
        return [{ ...advertise(), rssi: this.storedScans ? 0 : '-71', connect: advertisement.connect }];
      },
      find: async () => {
        if (this.findFails) throw new Error('Peripheral Not Found: peripheral-1');
        return advertise();
      },
      ...(this.subscriptionSupported ? {
        subscribeToAdvertisements: async (_uuid: string, _options: { rateLimitMs: number }, callback: (advertisement: BleAdvertisementLike) => void) => {
          this.advertisementCallback = callback;
        },
        unsubscribeFromAdvertisements: async () => {
          this.advertisementUnsubscribes++;
          this.advertisementCallback = undefined;
        },
      } : {}),
    };
  }
}

const silent = () => undefined;
let passed = 0;
function ok(name: string): void {
  passed++;
  console.log(`ok - ${name}`);
}

async function main(): Promise<void> {
  const fake = new FakeW400();
  const manager = fake.manager();
  const connection = new BonecoConnection(manager, 'peripheral-1', silent, FAST_TIMINGS);

  const discovered = await BonecoConnection.discoverDevices(manager);
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].data.pairingActive, false);
  assert.equal((await connection.scanForDevice(10))?.pairingActive, false);
  const freshScan = await connection.scanForDevice(10);
  assert.equal(freshScan?.fresh, true);
  fake.storedScans = true;
  const storedScan = await connection.scanForDevice(10);
  assert.equal(storedScan?.fresh, false, 'rssi 0 marks a stored advertisement');
  fake.storedScans = false;
  ok('discovery and pairing-mode scan, stored advertisements are recognised');

  await assert.rejects(connection.pair({ onWaitingForButton: () => undefined }), AuthRejectedError);
  ok('pairing outside pairing mode is refused with AuthRejectedError');

  fake.pairingMode = true;
  assert.equal((await connection.scanForDevice(10))?.pairingActive, true);
  let askedForButton = false;
  const pairResult = await connection.pair({
    onWaitingForButton: () => {
      askedForButton = true;
      setTimeout(() => fake.authAndService.notify(Buffer.from([0xC0, 0x01])), 20);
    },
  });
  fake.pairingMode = false;
  assert.equal(askedForButton, true);
  assert.equal(pairResult.deviceKeyHex, fake.deviceKey.toString('hex'));
  assert.equal(pairResult.name, 'W400');
  assert.equal(fake.openConnections, 0);
  ok('pairing with button confirmation returns the key and disconnects');

  await assert.rejects(connection.pair({ onWaitingForButton: () => undefined }), AuthRejectedError);
  ok('pairing without button press after pairing mode ended is refused');

  const key = pairResult.deviceKeyHex;
  const connectionsBefore = fake.connections;
  const written = await connection.run(key, async (session) => {
    const state = await session.readState();
    state.enabled = true;
    state.setTargetHumidity(60);
    await session.writeState(state);
    return new DeviceState(await session.readRawState());
  });
  assert.equal(written.enabled, true);
  assert.equal(written.targetHumidity, 60);
  const moduleInfo = await connection.run(key, async (session) => session.readBluetoothModuleInfo());
  assert.deepEqual(moduleInfo, { firmwareRevision: '2.0.17', modelNumber: 'BLE-W400' });
  await connection.run(key, async (session) => session.readState());
  assert.equal(fake.connections - connectionsBefore, 1, 'three operations share one connection');
  assert.equal(connection.lastAdvertisementData?.softwareVersion, '1.234');
  assert.equal(connection.isConnected, true);
  ok('login, write, and keep-alive reuse of the connection');

  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  assert.equal(connection.isConnected, false);
  assert.equal(fake.openConnections, 0);
  ok('disconnects after the idle time');

  fake.silentConnections = 1;
  const infoAfterRetry = await connection.run(key, async (session) => session.readInfo());
  assert.equal(infoAfterRetry.humidity, 41);
  ok('retries once when the W400 sends no nonce');

  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  fake.silentConnections = 2;
  assert.equal((await connection.run(key, async (session) => session.readInfo())).humidity, 41);
  ok('succeeds on the third connection attempt');

  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  fake.silentConnections = 6;
  await assert.rejects(connection.run(key, async () => undefined), /no nonce/);
  fake.silentConnections = 0;
  assert.equal(fake.openConnections, 0);
  ok('gives a clear error when the W400 stays silent');

  await connection.run(key, async (session) => session.readState());
  fake.dropLink();
  const connectionsBeforeDrop = fake.connections;
  await connection.run(key, async (session) => session.readState());
  assert.equal(fake.connections - connectionsBeforeDrop, 1, 'reconnects after a dropped link');
  ok('reconnects after the W400 dropped the link');

  fake.state.hang = true;
  const startedAt = Date.now();
  await assert.rejects(connection.run(key, async (session) => session.readState()), TimeoutError);
  const elapsed = Date.now() - startedAt;
  fake.state.hang = false;
  assert.ok(elapsed < 3_000, `hanging read gave up after ${elapsed} ms`);
  assert.equal(connection.isConnected, false);
  const recovered = await connection.run(key, async (session) => session.readState());
  assert.equal(recovered.targetHumidity, 60);
  ok(`a hanging Bluetooth read times out (${elapsed} ms) and the next operation works`);

  await assert.rejects(connection.run('00'.repeat(16), async () => undefined), AuthRejectedError);
  ok('wrong key is rejected without retry');

  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  const scansBefore = fake.scans;
  assert.equal(await connection.refreshSignalStrength(10), -71);
  assert.equal(await connection.refreshSignalStrength(10), -71);
  assert.equal(fake.scans - scansBefore, 1, 'no second scan within the refresh interval');
  assert.equal(await connection.run(key, async (session) => session.readSignalStrength()), -71);
  ok('signal strength comes from a scan (find() reports rssi 0), at most once per interval');

  assert.equal(toDbm('-63.4'), -63);
  assert.equal(toDbm(-90), -90);
  assert.equal(toDbm(0), null);
  assert.equal(toDbm(-127), null, '-127 means no measurement');
  assert.equal(toDbm(-126), -126);
  assert.equal(toDbm('n/a'), null);
  assert.equal(toDbm(undefined), null);
  ok('RSSI given as a string is parsed, 0 means unknown');

  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  fake.loginWindowMs = 50;
  fake.fullDiscoveryMs = 100;
  const discoveryLog: string[] = [];
  const targetedConnection = new BonecoConnection(manager, 'peripheral-1', (...args) => discoveryLog.push(args.join(' ')), FAST_TIMINGS);
  assert.equal((await targetedConnection.run(key, async (session) => session.readInfo())).humidity, 41);
  assert.ok(discoveryLog.findIndex((line) => line.startsWith('Service fdce1236'))
    < discoveryLog.findIndex((line) => line.startsWith('Service fdce1234')), 'login service is discovered first');
  assert.ok(discoveryLog.some((line) => line.startsWith('Logged in after')));
  await targetedConnection.dispose();
  ok('login-first targeted discovery stays inside the W400 login window');


  // An old Homey with neither getService nor targeted discovery: only slow full discovery, which misses the window.
  fake.supportsGetService = false;
  fake.targetedDiscovery = false;
  const slowLog: string[] = [];
  const slowConnection = new BonecoConnection(manager, 'peripheral-1', (...args) => slowLog.push(args.join(' ')), FAST_TIMINGS);
  await assert.rejects(slowConnection.run(key, async () => undefined), /Peripheral Not Found/);
  assert.equal(slowLog.filter((line) => /^Connection attempt \d of 6 failed/.test(line)).length, 6, 'all attempts tried');
  await slowConnection.dispose();
  fake.loginWindowMs = undefined;
  const fallbackConnection = new BonecoConnection(manager, 'peripheral-1', silent, FAST_TIMINGS);
  assert.equal((await fallbackConnection.run(key, async (session) => session.readInfo())).humidity, 41);
  assert.equal((await fallbackConnection.run(key, async (session) => session.readBluetoothModuleInfo())).modelNumber, 'BLE-W400');
  await fallbackConnection.dispose();
  fake.targetedDiscovery = true;
  fake.supportsGetService = true;
  fake.fullDiscoveryMs = 0;
  ok('slow full discovery misses the window on all attempts (the real-world failure); fallback works without the window');

  // A fresh connection object has no cached advertisement, like after an app restart.
  fake.findFails = true;
  const freshConnection = new BonecoConnection(manager, 'peripheral-1', silent, FAST_TIMINGS);
  assert.equal((await freshConnection.run(key, async (session) => session.readInfo())).humidity, 41);
  const missingConnection = new BonecoConnection(manager, 'another-peripheral', silent, FAST_TIMINGS);
  await assert.rejects(missingConnection.run(key, async () => undefined), /not in Bluetooth range/);
  await freshConnection.dispose();
  fake.findFails = false;
  ok('falls back to a full scan when find() reports Peripheral Not Found');

  const stayingConnection = new BonecoConnection(manager, 'peripheral-1', silent, FAST_TIMINGS);
  let dropNotifications = 0;
  stayingConnection.onConnectionDropped = () => { dropNotifications++; };
  stayingConnection.setStayConnected(true);
  await stayingConnection.run(key, async (session) => session.readState());
  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  assert.equal(stayingConnection.isConnected, true, 'no idle disconnect when staying connected');
  fake.dropLink();
  assert.equal(dropNotifications, 1, 'a dropped link is reported');
  assert.equal(stayingConnection.isConnected, false);
  await stayingConnection.run(key, async (session) => session.readState());
  assert.equal(stayingConnection.isConnected, true, 'reconnects on the next operation');
  stayingConnection.setStayConnected(false);
  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  assert.equal(stayingConnection.isConnected, false, 'idle disconnect again after switching off');
  assert.equal(dropNotifications, 1, 'own disconnects are not reported as drops');
  await stayingConnection.dispose();
  ok('stay connected: no idle disconnect, drop reported, switching off disconnects');

  const attConnection = new BonecoConnection(manager, 'peripheral-1', silent, FAST_TIMINGS);
  fake.state.failingReads = 1;
  assert.equal((await attConnection.run(key, async (session) => session.readState())).targetHumidity, 60);
  ok('an ATT error during the work is retried on a fresh connection');

  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  fake.state.failingReads = 5;
  await assert.rejects(
    attConnection.run(key, async (session) => session.readState()),
    (error: unknown) => error instanceof BluetoothStepError
      && /^Reading the state failed: Operation failed with ATT error: 0x0e$/.test(error.message),
  );
  fake.state.failingReads = 0;
  assert.equal(fake.openConnections, 0);
  assert.equal((await attConnection.run(key, async (session) => session.readState())).targetHumidity, 60);
  await attConnection.dispose();
  ok('a lasting ATT error names the failing step, and the next operation works again');

  const loginConnection = new BonecoConnection(manager, 'peripheral-1', silent, FAST_TIMINGS);
  fake.refusedLogins = 1;
  assert.equal((await loginConnection.run(key, async (session) => session.readInfo())).humidity, 41);
  ok('a single refused login with the right key is retried and succeeds');

  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  fake.refusedLogins = 2;
  await assert.rejects(loginConnection.run(key, async () => undefined), /refused the login/);
  fake.refusedLogins = 0;
  ok('two refusals in a row are reported as a refused login');

  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  fake.doubleNonce = true;
  const loginLog: string[] = [];
  const loggingConnection = new BonecoConnection(manager, 'peripheral-1', (...args) => loginLog.push(args.join(' ')), FAST_TIMINGS);
  loggingConnection.isDebugLogging = () => true;
  assert.equal((await loggingConnection.run(key, async (session) => session.readInfo())).humidity, 41);
  fake.doubleNonce = false;
  assert.ok(loginLog.some((line) => line.startsWith('Login +') && line.includes(' <- 01')), 'nonce logged');
  assert.ok(loginLog.some((line) => line.startsWith('Login +') && line.includes(' -> 0301')), 'login answer logged');
  assert.ok(loginLog.some((line) => line.includes('newest')), 'second nonce noticed');
  await loggingConnection.dispose();
  await loginConnection.dispose();
  ok('a second nonce is answered with the newest one, and login messages are logged');

  await sleep(FAST_TIMINGS.idleDisconnectMs + 100);
  fake.repeatNonce = true;
  const repeatLog: string[] = [];
  const repeatConnection = new BonecoConnection(manager, 'peripheral-1', (...args) => repeatLog.push(args.join(' ')), FAST_TIMINGS);
  repeatConnection.isDebugLogging = () => true;
  assert.equal((await repeatConnection.run(key, async (session) => session.readInfo())).humidity, 41);
  fake.repeatNonce = false;
  assert.equal(repeatLog.filter((line) => line.startsWith('Login +') && line.includes(' -> 0301')).length, 1,
    'a nonce delivered twice is answered once');
  await repeatConnection.dispose();
  ok('the same nonce delivered twice is answered only once');

  fake.endlessNonces = true;
  const endlessLog: string[] = [];
  const endlessConnection = new BonecoConnection(manager, 'peripheral-1', (...args) => endlessLog.push(args.join(' ')), FAST_TIMINGS);
  await assert.rejects(endlessConnection.run(key, async () => undefined), /keeps restarting the login \(different nonces: 6/);
  fake.endlessNonces = false;
  assert.ok(endlessLog.some((line) => line.startsWith('Login failed:') && line.includes('<- 01') && line.includes('-> 0301')),
    'the login exchange is logged on failure without debug logging');
  const events = endlessConnection.recentEvents;
  assert.ok(events.length > 0 && events.length <= 25, `${events.length} events kept`);
  assert.ok(events.some((line) => /^\d\d:\d\d:\d\d Connecting \(/.test(line)), 'connect recorded with time');
  assert.ok(events.some((line) => line.includes('Login failed:')), 'login failure recorded');
  await endlessConnection.dispose();
  ok('endless new nonces fail with counts, and the full login exchange is logged and recorded');

  // A device that was paired before is added again with its key: no pairing mode needed.
  {
    const knownFake = new FakeW400();
    const knownKey = knownFake.deviceKey.toString('hex');
    knownFake.pairingMode = false;
    const knownConnection = new BonecoConnection(knownFake.manager(), 'peripheral-1', silent, FAST_TIMINGS);
    const added = await knownConnection.loginWithKnownKey(knownKey);
    assert.equal(added.deviceKeyHex, knownKey);
    assert.equal(added.info.deviceType, 2);
    assert.equal(knownFake.openConnections, 0, 'the connection is closed afterwards');
    await assert.rejects(knownConnection.loginWithKnownKey('00'.repeat(16)), AuthRejectedError);
    await knownConnection.dispose();

    // The key is reported as soon as the device sends it during pairing.
    knownFake.pairingMode = true;
    let reportedKey = '';
    const pairingConnection = new BonecoConnection(knownFake.manager(), 'peripheral-1', silent, FAST_TIMINGS);
    await pairingConnection.pair({ onWaitingForButton: () => { setTimeout(() => knownFake.authAndService.notify(Buffer.from([0xC0, 0x01])), 20); }, onDeviceKey: (keyHex) => { reportedKey = keyHex; } });
    assert.equal(reportedKey, knownKey);
    await pairingConnection.dispose();
    ok('a known key adds the device without pairing mode; pairing reports the key as soon as it arrives');
  }

  // Deleting the device while a connection is being set up must not leave that connection open.
  {
    const deletedFake = new FakeW400();
    deletedFake.fullDiscoveryMs = 20;
    deletedFake.targetedDiscovery = false;
    const deletedKey = deletedFake.deviceKey.toString('hex');
    const deletedConnection = new BonecoConnection(deletedFake.manager(), 'peripheral-1', silent, FAST_TIMINGS);
    deletedConnection.setStayConnected(true);
    const pendingRun = deletedConnection.run(deletedKey, async (session) => session.readState());
    await sleep(5);
    await deletedConnection.dispose();
    await pendingRun.catch(() => undefined);
    await sleep(20);
    assert.equal(deletedFake.openConnections, 0, 'no connection stays open after dispose');
    await assert.rejects(deletedConnection.run(deletedKey, async (session) => session.readState()), /removed/);
    ok('a connection being set up while the device is deleted is closed, and no new one is opened');
  }

  // getService(uuid) is preferred for the login service when Homey offers it.
  {
    const getServiceFake = new FakeW400();
    const getServiceKey = getServiceFake.deviceKey.toString('hex');
    const getServiceConnection = new BonecoConnection(getServiceFake.manager(), 'peripheral-1', silent, FAST_TIMINGS);
    await getServiceConnection.run(getServiceKey, async (session) => session.readState());
    assert.ok(getServiceFake.getServiceCalls >= 1, 'getService was used for the targeted discovery');
    await getServiceConnection.dispose();

    // When Homey has no getService, it falls back to discoverServices([uuid]) and still works.
    const fallbackFake = new FakeW400();
    fallbackFake.supportsGetService = false;
    const fallbackKey = fallbackFake.deviceKey.toString('hex');
    const fallbackConnection = new BonecoConnection(fallbackFake.manager(), 'peripheral-1', silent, FAST_TIMINGS);
    await fallbackConnection.run(fallbackKey, async (session) => session.readState());
    assert.equal(fallbackFake.getServiceCalls, 0, 'getService not called when unsupported');
    await fallbackConnection.dispose();
    ok('getService is preferred and discoverServices is the fallback');
  }

  // Fail-fast: a login-service discovery slower than the deadline aborts and the next attempt retries.
  {
    const slowWarmupFake = new FakeW400();
    slowWarmupFake.slowWarmupConnects = 2; // first two connects are slow (beyond the 300 ms deadline)
    const slowWarmupKey = slowWarmupFake.deviceKey.toString('hex');
    const warmupLog: string[] = [];
    const slowWarmupConnection = new BonecoConnection(slowWarmupFake.manager(), 'peripheral-1', (...args) => warmupLog.push(args.join(' ')), FAST_TIMINGS);
    const info = await slowWarmupConnection.run(slowWarmupKey, async (session) => session.readInfo());
    assert.equal(info.humidity, 41, 'a later fast attempt succeeds');
    const failedAttempts = warmupLog.filter((line) => /Connection attempt \d of 6 failed/.test(line)).length;
    assert.equal(failedAttempts, 2, 'the two slow attempts failed fast and retried');
    assert.ok(warmupLog.some((line) => /timed out after 300 ms/.test(line)), 'the slow attempts hit the 300 ms deadline');
    await slowWarmupConnection.dispose();
    ok('a slow login-service discovery fails fast and a later attempt succeeds');
  }

  // Advertisement subscription: live pairing-mode updates with RSSI, foreign devices filtered, clean stop.
  {
    const subFake = new FakeW400();
    subFake.subscriptionSupported = true;
    const subConnection = new BonecoConnection(subFake.manager(), 'peripheral-1', silent, FAST_TIMINGS);
    assert.equal(subConnection.supportsAdvertisementSubscription(), true, 'subscription is available when the manager offers it');

    const updates: Array<{ pairingActive: boolean; rssiDbm: number | null }> = [];
    const stop = await subConnection.subscribeToAdvertisements((data) => {
      updates.push({ pairingActive: data.pairingActive, rssiDbm: data.rssiDbm });
    }, 1_000);

    subFake.emitAdvertisement(false, '-67');            // live, not in pairing mode
    subFake.emitAdvertisement(true, '-67');             // live, pairing mode
    subFake.emitAdvertisement(true, '-67', 'peripheral-2'); // another device: ignored by the wrapper

    assert.equal(updates.length, 2, 'only this device\'s advertisements are delivered');
    assert.equal(updates[0].pairingActive, false, 'pairing flag parsed (off)');
    assert.equal(updates[1].pairingActive, true, 'pairing flag parsed (on) from the live advertisement');
    assert.equal(updates[1].rssiDbm, -67, 'rssi parsed to dBm');

    await stop();
    assert.equal(subFake.advertisementUnsubscribes, 1, 'stop() unsubscribes');
    await stop();
    assert.equal(subFake.advertisementUnsubscribes, 1, 'stop() is idempotent');
    subFake.emitAdvertisement(true, '-67');
    assert.equal(updates.length, 2, 'no updates after the subscription is stopped');
    await subConnection.dispose();

    const noSubConnection = new BonecoConnection(new FakeW400().manager(), 'peripheral-1', silent, FAST_TIMINGS);
    assert.equal(noSubConnection.supportsAdvertisementSubscription(), false, 'not available without the manager methods');
    await noSubConnection.dispose();
    ok('advertisement subscription delivers live pairing-mode updates and unsubscribes cleanly');
  }

  // Two devices of the app scanning at the same moment take turns on the radio.
  let activeScans = 0;
  let mostActiveScans = 0;
  const countingManager: BleManagerLike = {
    discover: async (filter?: string[], timeout?: number) => {
      activeScans++;
      mostActiveScans = Math.max(mostActiveScans, activeScans);
      await sleep(30);
      try {
        return await manager.discover(filter, timeout);
      } finally {
        activeScans--;
      }
    },
    find: (uuid: string, timeout?: number) => manager.find(uuid, timeout),
  };
  const firstDevice = new BonecoConnection(countingManager, 'peripheral-1', silent, FAST_TIMINGS);
  const secondDevice = new BonecoConnection(countingManager, 'peripheral-2', silent, FAST_TIMINGS);
  await Promise.all([
    firstDevice.scanForDevice(10),
    secondDevice.scanForDevice(10),
    BonecoConnection.discoverDevices(countingManager, 10),
  ]);
  assert.equal(mostActiveScans, 1, 'scans of different devices never overlap');
  ok('scans of several devices take turns (app-wide radio lock)');

  await Promise.all([
    connection.run(key, async (session) => session.readState()),
    connection.run(key, async (session) => session.readInfo()),
  ]);
  await connection.dispose();
  assert.equal(fake.openConnections, 0);
  ok(`dispose closes everything (${fake.connections} connections in total)`);
}

main().then(() => console.log(`\n${passed} connection tests passed`)).catch((error) => {
  console.error(error);
  process.exit(1);
});
