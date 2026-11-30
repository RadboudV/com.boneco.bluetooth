/*
 * Bluetooth connection to a BONECO device (W400, H-series, F-series) through Homey's BLE manager.
 *
 * - Every Bluetooth step has its own timeout, so a stuck Homey BLE call can never hang the app.
 * - After an operation the connection stays open for a short idle period, so a burst of changes
 *   (slider moves, several flow actions) does not pay for a scan + connect + login each time.
 *   After the idle period it disconnects, so the BONECO phone app can connect between polls.
 * - Opening a connection is retried once: the W400 sometimes stays silent (no nonce) on the
 *   first connection after the previous one was dropped.
 */

import {
  AuthSession, AuthState, BluetoothModuleInfo, DeviceInfo, DeviceState,
  parseAdvertisement, parseDeviceInfo, parseDeviceName, parseTextCharacteristic, AdvertisementData,
} from './protocol';
import {
  AuthCharacteristics, DataCharacteristics, GattAccess,
} from './gatt';
import { DeviceFamily } from './models';
import { loginMessageForLog } from './known-keys';

// Minimal shapes of the Homey BLE objects this file uses (see the Homey SDK v3 docs:
// ManagerBLE, BleAdvertisement, BlePeripheral, BleService, BleCharacteristic).
export interface BleCharacteristicLike {
  uuid: string;
  read(): Promise<Buffer>;
  write(data: Buffer): Promise<unknown>;
  subscribeToNotifications(callback: (data: Buffer) => void): Promise<void>;
  unsubscribeFromNotifications(): Promise<void>;
}

export interface BleServiceLike {
  uuid: string;
  characteristics?: BleCharacteristicLike[];
  discoverCharacteristics(filter?: string[]): Promise<BleCharacteristicLike[]>;
}

export interface BlePeripheralLike {
  discoverAllServicesAndCharacteristics(): Promise<BleServiceLike[]>;
  /** Discover only the given services (UUIDs lowercase without dashes). Some Homey versions discover all and filter. */
  discoverServices?(serviceFilter?: string[]): Promise<BleServiceLike[]>;
  /** Discover a single service by UUID (a targeted query, not a full discovery). Preferred when present. */
  getService?(serviceUuid: string): Promise<BleServiceLike | undefined> | BleServiceLike | undefined;
  disconnect(): Promise<void>;
  once?(event: 'disconnect', listener: () => void): unknown;
  /** Signal strength in dBm (Homey reports 0 when unknown). */
  rssi?: number | string;
}

export interface BleAdvertisementLike {
  uuid: string;
  address: string;
  localName?: string;
  rssi?: number | string;
  connectable?: boolean;
  manufacturerData?: Buffer;
  connect(): Promise<BlePeripheralLike>;
}

export interface BleManagerLike {
  discover(serviceFilter?: string[], timeout?: number): Promise<BleAdvertisementLike[]>;
  find(peripheralUuid: string, timeout?: number): Promise<BleAdvertisementLike>;
  /**
   * Push stream of a peripheral's advertisements, without a GATT connection. Only on Homeys with the
   * 'ble-advertisements' feature (Homey Pro 2023+, Pro mini, Self-Hosted Server); undefined elsewhere,
   * so callers check supportsAdvertisementSubscription() first and fall back to scanning.
   */
  subscribeToAdvertisements?(
    peripheralUuid: string,
    options: { rateLimitMs: number },
    callback: (advertisement: BleAdvertisementLike) => void,
  ): Promise<void>;
  unsubscribeFromAdvertisements?(peripheralUuid: string): Promise<void>;
}

/** Parsed advertisement with its signal strength in dBm (null when Homey reports no usable RSSI). */
export type AdvertisementUpdate = AdvertisementData & { rssiDbm: number | null };

export type Logger = (...args: unknown[]) => void;

/** What can be done while connected and authenticated. */
export interface ConnectedSession {
  readState(): Promise<DeviceState>;
  writeState(state: DeviceState): Promise<void>;
  readInfo(): Promise<DeviceInfo>;
  readName(): Promise<string>;
  readRawState(): Promise<Buffer>;
  readRawInfo(): Promise<Buffer>;
  /** Versions from the standard Device Information Service; fields the W400 does not offer are left out. */
  readBluetoothModuleInfo(): Promise<BluetoothModuleInfo>;
  /**
   * Signal strength in dBm: measured on the open connection when Homey supports that,
   * otherwise taken from the last advertisement. Null when unknown.
   */
  readSignalStrength(): Promise<number | null>;
}

export interface PairingCallbacks {
  /** Called when the W400 waits for the power-button press. */
  onWaitingForButton(): void;
  /** Called as soon as the device has sent its key, also when the login with it fails afterwards. */
  onDeviceKey?(deviceKeyHex: string): void;
}

export interface ConnectionTimings {
  /** Timeout of one Bluetooth step (read, write, subscribe, discovery, ...). */
  stepTimeoutMs: number;
  /** Timeout of the connect itself; Homey gives up on its own after about 10 s. */
  connectTimeoutMs: number;
  /** Refresh the signal strength with a short scan when the last value is older than this. */
  signalRefreshMs: number;
  /** Timeout of the scan that finds the W400 before connecting. */
  findTimeoutMs: number;
  /** How long to wait for the nonce after subscribing to the auth characteristic. */
  nonceTimeoutMs: number;
  /** Login timeout once the nonce is there (normal connect). */
  loginTimeoutMs: number;
  /**
   * Deadline for discovering the login service during connect+login. The W400 answers the first GATT
   * request 3.6-6.2 s after connect (variable), and drops the link ~5 s after connect, so a connect
   * slower than this is already lost: fail fast and let the next attempt try a fresh connect.
   */
  loginServiceDeadlineMs: number;
  /** Pairing timeout, including the wait for the button press. */
  pairingTimeoutMs: number;
  /** Disconnect after this much idle time. */
  idleDisconnectMs: number;
  /** Pause before the retry of a failed connection attempt. */
  retryDelayMs: number;
}

const MAX_RECORDED_EVENTS = 25;
/**
 * Connection attempts per operation (each with its own scan, connect, discovery and login). The connect
 * time is roughly a coin flip against the W400's login window, so more attempts raise the odds of
 * catching a fast one; fail-fast (loginServiceDeadlineMs) keeps each miss cheap.
 */
const CONNECTION_ATTEMPTS = 6;
/** Homey's discover() may run longer than the requested scan time. */
const SCAN_MARGIN_MS = 15_000;
/** After a failed signal scan, try again after this long. */
const SIGNAL_RETRY_MS = 60_000;

export const DEFAULT_TIMINGS: ConnectionTimings = {
  stepTimeoutMs: 8_000,
  connectTimeoutMs: 15_000,
  signalRefreshMs: 5 * 60_000,
  findTimeoutMs: 10_000,
  nonceTimeoutMs: 6_000,
  loginTimeoutMs: 8_000,
  loginServiceDeadlineMs: 5_000,
  pairingTimeoutMs: 90_000,
  idleDisconnectMs: 15_000,
  retryDelayMs: 2_000,
};

interface OpenConnection {
  peripheral: BlePeripheralLike;
  session: ConnectedSession;
  deviceKeyHex: string;
  dropped: boolean;
}

export class TimeoutError extends Error {}

/** The W400 answered, but refused the login or pairing; retrying will not help. */
export class AuthRejectedError extends Error {}

/** Reject when the promise does not settle in time (the underlying call is left to finish on its own). */
/**
 * A Homey Bluetooth call failed (for example "Operation failed with ATT error: 0x0e").
 * The message names the step, so the log shows where it went wrong.
 */
export class BluetoothStepError extends Error {}

/**
 * Reject when the promise does not settle in time (the underlying call is left to finish on its own).
 * Errors of the call itself are re-thrown as BluetoothStepError with the step name in front.
 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${what} timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  const labelled = promise.catch((error: unknown) => {
    throw new BluetoothStepError(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  return Promise.race([labelled, timeout]).finally(() => clearTimeout(timer));
}

/** Parse an RSSI value (number or numeric string) into dBm; null when missing or not plausible. */
export function toDbm(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const dbm = Math.round(Number(value));
  // -127 and below mean "no measurement" (the W400 reports -127 over an open connection).
  return Number.isFinite(dbm) && dbm < 0 && dbm > -127 ? dbm : null;
}

function describeNonces(authSession: AuthSession): string {
  return `different nonces: ${authSession.nonceCount}, repeated deliveries: ${authSession.duplicateNonceCount}`;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * App-wide lock on Homey's Bluetooth radio, shared by all BONECO devices of the app. Scans and the
 * connect + login phase of different devices take turns instead of overlapping: Homey's BLE stack
 * handles one scan at a time, and a parallel scan slows down the login of another device past the
 * device's ~5 s login window. Work on an already open connection does not take the lock.
 */
class RadioLock {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

export const radioLock = new RadioLock();

export class BonecoConnection {
  /** Serialises operations: one Bluetooth connection at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  private open?: OpenConnection;
  private cachedAdvertisement?: BleAdvertisementLike;
  private idleTimer?: NodeJS.Timeout;
  private disposed = false;
  /** Keep the connection open between operations instead of disconnecting after the idle time. */
  private stayConnected = false;
  /** Called when an open connection drops unexpectedly (not when the app disconnects itself). */
  onConnectionDropped?: () => void;
  /** When this returns true, every login message to and from the W400 is logged (hex). */
  isDebugLogging?: () => boolean;
  private readonly timings: ConnectionTimings;
  private readonly log: Logger;
  /** The most recent connection events (with time), for the "Last error" diagnostics. */
  private readonly events: string[] = [];
  /** Name used in messages, for example "The W400 refused the login". */
  deviceLabel = 'W400';
  /** Protocol variant used to read the state. */
  deviceFamily: DeviceFamily = DeviceFamily.Humidifier;

  constructor(
    private readonly ble: BleManagerLike,
    private readonly peripheralUuid: string,
    log: Logger,
    timings: Partial<ConnectionTimings> = {},
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
    this.log = (...args: unknown[]) => {
      this.recordEvent(args.map((argument) => (argument instanceof Error ? argument.message : String(argument))).join(' '));
      log(...args);
    };
  }

  /** Recent connection events, oldest first, each as "HH:MM:SS text". */
  get recentEvents(): string[] {
    return [...this.events];
  }

  private recordEvent(text: string): void {
    const time = new Date().toISOString().slice(11, 19);
    this.events.push(`${time} ${text}`);
    if (this.events.length > MAX_RECORDED_EVENTS) this.events.shift();
  }

  /** Scan for BONECO devices that advertise the BONECO manufacturer data. */
  static async discoverDevices(ble: BleManagerLike, timeoutMs = 10_000, onScanned?: (totalAdvertisements: number) => void):
    Promise<Array<{ advertisement: BleAdvertisementLike; data: AdvertisementData }>> {
    const advertisements = await radioLock.run(
      () => withTimeout(ble.discover(undefined, timeoutMs), timeoutMs + 5_000, 'Bluetooth scan'),
    );
    onScanned?.(advertisements.length);
    return advertisements
      .map((advertisement) => ({ advertisement, data: parseAdvertisement(advertisement.manufacturerData) }))
      .filter((entry) => entry.data.isBonecoDevice);
  }

  /**
   * Fresh scan for this device (used while waiting for pairing mode).
   * `fresh` is false when Homey returned a stored copy of an older advertisement: those report rssi 0,
   * and their pairing flag may be out of date.
   */
  async scanForDevice(scanMs = 3_000): Promise<(AdvertisementData & { fresh: boolean }) | undefined> {
    const advertisements = await radioLock.run(
      () => withTimeout(this.ble.discover(undefined, scanMs), scanMs + SCAN_MARGIN_MS, 'Bluetooth scan'),
    );
    const advertisement = advertisements.find((candidate) => candidate.uuid === this.peripheralUuid);
    if (!advertisement) return undefined;
    this.noteAdvertisement(advertisement);
    return { ...parseAdvertisement(advertisement.manufacturerData), fresh: toDbm(advertisement.rssi) !== null };
  }

  /** Whether this Homey's BLE manager offers advertisement subscriptions (the 'ble-advertisements' feature). */
  supportsAdvertisementSubscription(): boolean {
    return typeof this.ble.subscribeToAdvertisements === 'function'
      && typeof this.ble.unsubscribeFromAdvertisements === 'function';
  }

  /**
   * Subscribe to this device's advertisements: push updates with the parsed state, pairing flag and
   * signal strength, without opening a GATT connection. Returns a function that stops the subscription.
   * Unlike scanForDevice these are always live advertisements (no stored copies), so the pairing flag and
   * RSSI are current. Only works when supportsAdvertisementSubscription() is true; check that first and
   * fall back to scanForDevice otherwise.
   */
  async subscribeToAdvertisements(onData: (data: AdvertisementUpdate) => void, rateLimitMs: number): Promise<() => Promise<void>> {
    const { subscribeToAdvertisements, unsubscribeFromAdvertisements } = this.ble;
    if (!subscribeToAdvertisements || !unsubscribeFromAdvertisements) {
      throw new Error('This Homey does not support advertisement subscriptions');
    }
    await subscribeToAdvertisements.call(this.ble, this.peripheralUuid, { rateLimitMs }, (advertisement) => {
      if (advertisement.uuid !== this.peripheralUuid || this.disposed) return;
      this.noteAdvertisement(advertisement);
      onData({ ...parseAdvertisement(advertisement.manufacturerData), rssiDbm: toDbm(advertisement.rssi) });
    });
    let stopped = false;
    return async () => {
      if (stopped) return;
      stopped = true;
      await unsubscribeFromAdvertisements.call(this.ble, this.peripheralUuid).catch(() => undefined);
    };
  }

  /** Last signal strength from a scan, in dBm; null until a scan found the W400 with a usable value. */
  private lastSignalStrength: number | null = null;
  private lastSignalScanAt = 0;

  /**
   * Refresh the signal strength with a short scan, at most every signalRefreshMs.
   * Homey has no RSSI for an open connection (updateRssi is not supported, the connected
   * peripheral reports 0), and the W400 does not advertise while connected, so this is skipped
   * while a connection is open. The scan result also refreshes the cached advertisement.
   */
  refreshSignalStrength(scanMs = 3_000): Promise<number | null> {
    if (this.disposed) return Promise.resolve(null);
    return this.enqueue(async () => {
      if (this.isConnected || Date.now() - this.lastSignalScanAt < this.timings.signalRefreshMs) {
        return this.lastSignalStrength;
      }
      this.lastSignalScanAt = Date.now();
      let found = false;
      try {
        const advertisements = await radioLock.run(
          () => withTimeout(this.ble.discover(undefined, scanMs), scanMs + SCAN_MARGIN_MS, 'Signal scan'),
        );
        const advertisement = advertisements.find((candidate) => candidate.uuid === this.peripheralUuid);
        if (advertisement) {
          found = true;
          this.noteAdvertisement(advertisement);
          this.log(`Signal scan: rssi ${advertisement.rssi}`);
        } else {
          this.log(`Signal scan: ${this.deviceLabel} not seen`);
        }
      } catch (error) {
        this.log('Signal scan failed:', errorMessage(error));
      }
      // Try again in a minute instead of waiting the whole refresh interval.
      if (!found) this.lastSignalScanAt = Date.now() - this.timings.signalRefreshMs + SIGNAL_RETRY_MS;
      return this.lastSignalStrength;
    });
  }

  /** Remember an advertisement of this W400, and its signal strength when Homey reports one (0 = unknown). */
  private noteAdvertisement(advertisement: BleAdvertisementLike): void {
    this.cachedAdvertisement = advertisement;
    const dbm = toDbm(advertisement.rssi);
    if (dbm !== null) this.lastSignalStrength = dbm;
  }

  /** Manufacturer data of the most recent advertisement seen for this W400. */
  get lastAdvertisementData(): AdvertisementData | undefined {
    return this.cachedAdvertisement ? parseAdvertisement(this.cachedAdvertisement.manufacturerData) : undefined;
  }

  get isConnected(): boolean {
    return this.open !== undefined && !this.open.dropped;
  }

  /**
   * Run work on an authenticated connection (opened when needed, kept open for a short idle time).
   * If the work fails on a connection that was already open, it is retried once on a fresh one;
   * the work must therefore be safe to repeat (reads, and writes of a complete state, are).
   */
  run<T>(deviceKeyHex: string, work: (session: ConnectedSession) => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('Connection closed: the device was removed'));
    if (!deviceKeyHex) return Promise.reject(new Error('No pairing key stored; repair the device'));
    return this.enqueue(async () => {
      this.cancelIdleTimer();
      try {
        const reused = this.isConnected && this.open?.deviceKeyHex === deviceKeyHex;
        let workStarted = false;
        try {
          const connection = await this.ensureOpen(deviceKeyHex);
          workStarted = true;
          return await work(connection.session);
        } catch (error) {
          await this.close();
          // Retry once on a completely fresh connection (new scan) when the work failed: on a reused
          // connection that may have gone stale, or with a Bluetooth error such as ATT 0x0e.
          // ensureOpen() already retried the connection itself, and a refused login will not get better.
          const retry = workStarted && (reused || error instanceof BluetoothStepError || error instanceof TimeoutError);
          if (!retry || error instanceof AuthRejectedError) throw error;
          this.log('Operation failed, retrying on a new connection:', errorMessage(error));
          this.cachedAdvertisement = undefined;
          await delay(this.timings.retryDelayMs);
          const connection = await this.ensureOpen(deviceKeyHex);
          return await work(connection.session);
        }
      } catch (error) {
        await this.close();
        throw error;
      } finally {
        this.scheduleIdleClose();
      }
    });
  }

  /**
   * First-time pairing. Call when the W400 is in pairing mode (power button held 7 s, LED flashes blue);
   * the user then confirms by pressing the power button once. Returns the new device key (hex).
   */
  pair(callbacks: PairingCallbacks): Promise<{ deviceKeyHex: string; name: string; info: DeviceInfo }> {
    return this.enqueue(async () => {
      this.cancelIdleTimer();
      await this.close();
      // Only the connect takes the radio lock: the login then waits up to 90 s for the button press.
      const { peripheral, gatt } = await radioLock.run(() => this.connect());
      try {
        const authSession = new AuthSession();
        await this.authorize(await gatt.authCharacteristics(), authSession, this.timings.pairingTimeoutMs, callbacks);
        const session = this.createSession(await gatt.dataCharacteristics(), gatt);
        const name = await session.readName();
        const info = await session.readInfo();
        return { deviceKeyHex: authSession.deviceKeyHex, name, info };
      } finally {
        await this.disconnectPeripheral(peripheral);
      }
    });
  }

  /**
   * Add a device with a key it gave before, without pairing mode: a normal login, then read name and info.
   * The W400 hands out the same key at every pairing, so a key from an earlier (even failed) pairing works.
   */
  async loginWithKnownKey(deviceKeyHex: string): Promise<{ deviceKeyHex: string; name: string; info: DeviceInfo }> {
    try {
      return await this.run(deviceKeyHex, async (session) => ({
        deviceKeyHex,
        name: await session.readName(),
        info: await session.readInfo(),
      }));
    } finally {
      await this.close();
    }
  }

  /** Disconnect and stop timers (device deleted / app stopping). */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.cancelIdleTimer();
    await this.close();
  }

  // -------------------------------------------------------------------------

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  /**
   * Stay connected: never disconnect on idle. The W400 accepts one Bluetooth connection at a time,
   * so the BONECO phone app cannot connect while this is on.
   */
  setStayConnected(stayConnected: boolean): void {
    this.stayConnected = stayConnected;
    if (stayConnected) this.cancelIdleTimer();
    else this.scheduleIdleClose();
  }

  private scheduleIdleClose(): void {
    this.cancelIdleTimer();
    if (!this.open || this.disposed || this.stayConnected) return;
    this.idleTimer = setTimeout(() => {
      this.enqueue(() => this.close()).catch(() => undefined);
    }, this.timings.idleDisconnectMs);
  }

  private async ensureOpen(deviceKeyHex: string): Promise<OpenConnection> {
    if (this.open && !this.open.dropped && this.open.deviceKeyHex === deviceKeyHex) return this.open;
    await this.close();

    let lastError: unknown;
    // The connect time is a coin flip against the W400's ~5 s login window, so about half of the
    // attempts miss it: try up to CONNECTION_ATTEMPTS times, each failing fast when the connect is slow.
    for (let attempt = 1; attempt <= CONNECTION_ATTEMPTS; attempt++) {
      if (this.disposed) throw new Error('Connection closed: the device was removed');
      try {
        // Connect + login holds the app-wide radio lock, so another BONECO device's scan cannot delay the login.
        const { peripheral, data, gatt } = await radioLock.run(async () => {
          const opened = await this.connect();
          try {
            // Login first: the device drops a connection that has not logged in within about 5 s.
            const startedAt = Date.now();
            // Fail fast: a login-service discovery slower than the window means this connect already lost.
            const authCharacteristics = await opened.gatt.authCharacteristics(this.timings.loginServiceDeadlineMs);
            await this.authorize(authCharacteristics, new AuthSession(deviceKeyHex), this.timings.loginTimeoutMs);
            this.log(`Logged in after ${Date.now() - startedAt} ms`);
            return { ...opened, data: await opened.gatt.dataCharacteristics() };
          } catch (error) {
            await this.disconnectPeripheral(opened.peripheral);
            throw error;
          }
        });
        // dispose() ran while this connection was being set up: close it instead of keeping it open.
        if (this.disposed) {
          await this.disconnectPeripheral(peripheral);
          throw new Error('Connection closed: the device was removed');
        }
        const connection: OpenConnection = {
          peripheral,
          session: this.createSession(data, gatt),
          deviceKeyHex,
          dropped: false,
        };
        peripheral.once?.('disconnect', () => {
          if (connection.dropped || this.open !== connection) return;
          connection.dropped = true;
          this.log(`The ${this.deviceLabel} dropped the Bluetooth connection`);
          this.onConnectionDropped?.();
        });
        this.open = connection;
        return connection;
      } catch (error) {
        lastError = error;
        // A refused login is retried once on a new connection: the same key works on most attempts,
        // so a single refusal is usually a glitch in the login exchange, not a wrong key.
        if (error instanceof AuthRejectedError && attempt >= 2) throw error;
        // After a Bluetooth error (ATT/GATT) the next attempt starts with a fresh scan; after a missing
        // nonce the cached advertisement is kept (the W400 was found, it just did not answer).
        if (error instanceof BluetoothStepError) this.cachedAdvertisement = undefined;
        this.log(`Connection attempt ${attempt} of ${CONNECTION_ATTEMPTS} failed:`, errorMessage(error));
        if (attempt < CONNECTION_ATTEMPTS) await delay(this.timings.retryDelayMs);
      }
    }
    throw lastError;
  }

  private async close(): Promise<void> {
    const connection = this.open;
    this.open = undefined;
    if (connection) {
      this.log('Disconnecting');
      await this.disconnectPeripheral(connection.peripheral);
    }
  }

  /**
   * Find the W400's advertisement. Homey's find() sometimes answers "Peripheral Not Found" although
   * the W400 is in range (it advertises slowly, or the scan was short); a full scan is tried next.
   */
  private async locateAdvertisement(): Promise<BleAdvertisementLike> {
    if (this.cachedAdvertisement) return this.cachedAdvertisement;
    const findTimeoutMs = this.timings.findTimeoutMs;
    try {
      const found = await withTimeout(this.ble.find(this.peripheralUuid, findTimeoutMs), findTimeoutMs + 5_000, `Finding the ${this.deviceLabel}`);
      this.noteAdvertisement(found);
      return found;
    } catch (findError) {
      this.log(`find() did not return the ${this.deviceLabel}, trying a full scan:`, errorMessage(findError));
      const advertisements = await withTimeout(
        this.ble.discover(undefined, findTimeoutMs), findTimeoutMs + SCAN_MARGIN_MS, 'Bluetooth scan',
      );
      const advertisement = advertisements.find((candidate) => candidate.uuid === this.peripheralUuid);
      if (!advertisement) {
        throw new Error(`The ${this.deviceLabel} is not in Bluetooth range of Homey (Peripheral Not Found)`);
      }
      this.noteAdvertisement(advertisement);
      return advertisement;
    }
  }

  private async connect(): Promise<{ peripheral: BlePeripheralLike; gatt: GattAccess }> {
    const usedCache = this.cachedAdvertisement !== undefined;
    const advertisement = await this.locateAdvertisement();
    this.log(`Connecting (${usedCache ? 'known advertisement' : 'after scan'}, rssi ${advertisement.rssi ?? '?'})`);
    let peripheral: BlePeripheralLike;
    try {
      peripheral = await withTimeout(advertisement.connect(), this.timings.connectTimeoutMs, 'Bluetooth connect');
    } catch (error) {
      this.cachedAdvertisement = undefined;
      throw error;
    }
    this.cachedAdvertisement = advertisement;
    this.log('Connected');
    return {
      peripheral,
      gatt: new GattAccess(peripheral, this.timings.stepTimeoutMs, this.log, withTimeout),
    };
  }


  private createSession(characteristics: DataCharacteristics, gatt: GattAccess): ConnectedSession {
    const step = this.timings.stepTimeoutMs;
    const read = (characteristic: BleCharacteristicLike, what: string) => withTimeout(characteristic.read(), step, what);
    return {
      readRawState: () => read(characteristics.state, 'Reading the state'),
      readRawInfo: () => read(characteristics.info, 'Reading the device info'),
      readState: async () => new DeviceState(await read(characteristics.state, 'Reading the state'), this.deviceFamily),
      writeState: async (state: DeviceState) => {
        await withTimeout(characteristics.state.write(state.toBuffer()), step, 'Writing the state');
      },
      readInfo: async () => parseDeviceInfo(await read(characteristics.info, 'Reading the device info')),
      readName: async () => parseDeviceName(await read(characteristics.name, 'Reading the device name')),
      // Homey has no RSSI for an open connection, the W400 does not advertise while connected, and
      // its own report (byte 0 of fdce2348) is always -127: while connected this is the last scan value.
      readSignalStrength: async () => this.lastSignalStrength,
      readBluetoothModuleInfo: async () => {
        const result: BluetoothModuleInfo = {};
        for (const [field, characteristic] of Object.entries(await gatt.moduleInfoCharacteristics())) {
          try {
            result[field as keyof BluetoothModuleInfo] = parseTextCharacteristic(
              await read(characteristic, `Reading ${field}`),
            );
          } catch (error) {
            this.log(`Could not read ${field}:`, errorMessage(error));
          }
        }
        return result;
      },
    };
  }

  /** Port of pyboneco BonecoClient.authorize(), with timeouts. */
  private async authorize(
    characteristics: AuthCharacteristics,
    authSession: AuthSession,
    timeoutMs: number,
    pairingCallbacks?: PairingCallbacks,
    nonceTimeoutMs = this.timings.nonceTimeoutMs,
  ): Promise<void> {
    const step = this.timings.stepTimeoutMs;
    const pendingStates: AuthState[] = [];
    let wakeUp: (() => void) | undefined;
    authSession.onStateChange((state) => {
      pendingStates.push(state);
      wakeUp?.();
    });

    const startedAt = Date.now();
    const nextState = async (): Promise<AuthState> => {
      while (pendingStates.length === 0) {
        const waitingForNonce = authSession.state === AuthState.WaitingForNonce;
        const deadline = startedAt + (waitingForNonce ? nonceTimeoutMs : timeoutMs);
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new TimeoutError(waitingForNonce
            ? `The ${this.deviceLabel} did not start the login (no nonce received). Is the BONECO app connected to it?`
            : `Login timed out in state ${AuthState[authSession.state]}`);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, remaining);
          wakeUp = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wakeUp = undefined;
      }
      return pendingStates.shift() as AuthState;
    };

    // Every login message is kept, so a failed login can be logged in full even without debug logging.
    const loginTrace: string[] = [];
    const debug = (direction: string, data: Buffer) => {
      // The key message is masked: the log ends up in the console, in "Last error" and in bug reports.
      const line = `+${Date.now() - startedAt}ms ${direction} ${loginMessageForLog(data.toString('hex'))}`;
      if (loginTrace.length < 40) loginTrace.push(line);
      if (this.isDebugLogging?.()) this.log(`Login ${line}`);
    };
    const writeAuth = async (data: Buffer, what: string) => {
      debug('->', data);
      await withTimeout(characteristics.auth.write(data), step, what);
    };

    let serviceSubscribed = false;
    await withTimeout(
      characteristics.auth.subscribeToNotifications((data) => {
        debug('<-', data);
        authSession.handleAuthNotification(data);
      }),
      step, 'Subscribing to login messages',
    );
    try {
      for (;;) {
        const state = await nextState();
        this.log('Auth state', AuthState[state]);
        switch (state) {
          case AuthState.AuthError:
            throw new AuthRejectedError(pairingCallbacks
              ? `The ${this.deviceLabel} refused pairing. Is it in pairing mode (LED flashing blue)?`
              : `The ${this.deviceLabel} refused the login (${describeNonces(authSession)})`);
          case AuthState.GotNonce:
            if (!pairingCallbacks) throw new AuthRejectedError(`The ${this.deviceLabel} asked for pairing; repair the device`);
            await withTimeout(characteristics.authAndService.subscribeToNotifications(
              (data) => authSession.handleServiceNotification(data),
            ), step, 'Subscribing to the button confirmation');
            serviceSubscribed = true;
            await writeAuth(authSession.challengeResponse(0), 'Pairing request');
            break;
          case AuthState.ConfirmWaiting:
            pairingCallbacks?.onWaitingForButton();
            break;
          case AuthState.Confirmed:
            if (serviceSubscribed) {
              await withTimeout(characteristics.authAndService.unsubscribeFromNotifications(), step, 'Unsubscribing');
              serviceSubscribed = false;
            }
            await writeAuth(authSession.keyRequestBuffer(), 'Requesting the key');
            break;
          case AuthState.GotDeviceKey:
            if (pairingCallbacks) pairingCallbacks.onDeviceKey?.(authSession.deviceKeyHex);
            if (authSession.nonceCount > 5) {
              throw new BluetoothStepError(`The ${this.deviceLabel} keeps restarting the login (${describeNonces(authSession)})`);
            }
            if (authSession.nonceCount > 1) this.log(`The ${this.deviceLabel} sent a new nonce; answering with the newest one`);
            await writeAuth(authSession.challengeResponse(1), 'Login');
            break;
          case AuthState.AuthSuccess:
            return;
          default:
            this.log('Unexpected auth state', state);
        }
      }
    } catch (error) {
      this.log(`Login failed: ${errorMessage(error)}. Login messages: ${loginTrace.join(' | ') || 'none'}`);
      throw error;
    } finally {
      authSession.onStateChange(() => undefined);
      if (serviceSubscribed) {
        await withTimeout(characteristics.authAndService.unsubscribeFromNotifications(), step, 'Unsubscribing')
          .catch(() => undefined);
      }
      await withTimeout(characteristics.auth.unsubscribeFromNotifications(), step, 'Unsubscribing')
        .catch(() => undefined);
    }
  }

  private async disconnectPeripheral(peripheral: BlePeripheralLike): Promise<void> {
    try {
      await withTimeout(peripheral.disconnect(), this.timings.stepTimeoutMs, 'Disconnect');
    } catch (error) {
      const message = errorMessage(error);
      this.log(/Peripheral Not Found/i.test(message) ? 'Already disconnected' : `Disconnect failed (ignored): ${message}`);
    }
  }
}

