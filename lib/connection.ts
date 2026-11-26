/*
 * Bluetooth connection to a BONECO W400 through Homey's BLE manager.
 *
 * Every operation follows the same pattern as ha-boneco: connect, authenticate,
 * do the work, disconnect. The W400 accepts only one Bluetooth connection at a time,
 * so staying disconnected between polls keeps the BONECO phone app usable.
 */

import {
  AuthSession, AuthState, DeviceInfo, DeviceState, UUIDS,
  normalizeUuid, parseAdvertisement, parseDeviceInfo, parseDeviceName, AdvertisementData,
} from './protocol';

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
  disconnect(): Promise<void>;
}

export interface BleAdvertisementLike {
  uuid: string;
  address: string;
  localName?: string;
  rssi?: number;
  connectable?: boolean;
  manufacturerData?: Buffer;
  connect(): Promise<BlePeripheralLike>;
}

export interface BleManagerLike {
  discover(serviceFilter?: string[], timeout?: number): Promise<BleAdvertisementLike[]>;
  find(peripheralUuid: string, timeout?: number): Promise<BleAdvertisementLike>;
}

export type Logger = (...args: unknown[]) => void;

/** What can be done while connected and authenticated. */
export interface ConnectedSession {
  readState(): Promise<DeviceState>;
  writeState(state: DeviceState): Promise<void>;
  readInfo(): Promise<DeviceInfo>;
  readName(): Promise<string>;
  readRawState(): Promise<Buffer>;
  readRawInfo(): Promise<Buffer>;
}

export interface PairingCallbacks {
  /** Called when the W400 waits for the power-button press. */
  onWaitingForButton(): void;
}

const NORMAL_AUTH_TIMEOUT_MS = 20_000;
const PAIRING_AUTH_TIMEOUT_MS = 90_000;
const FIND_TIMEOUT_MS = 15_000;

interface Characteristics {
  auth: BleCharacteristicLike;
  authAndService: BleCharacteristicLike;
  state: BleCharacteristicLike;
  info: BleCharacteristicLike;
  name: BleCharacteristicLike;
}

export class BonecoConnection {
  /** Serialises operations: one Bluetooth connection at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ble: BleManagerLike,
    private readonly peripheralUuid: string,
    private readonly log: Logger,
  ) {}

  /** Scan for BONECO devices that advertise the BONECO manufacturer data. */
  static async discoverDevices(ble: BleManagerLike, timeoutMs = 10_000):
    Promise<Array<{ advertisement: BleAdvertisementLike; data: AdvertisementData }>> {
    const advertisements = await ble.discover(undefined, timeoutMs);
    return advertisements
      .map((advertisement) => ({ advertisement, data: parseAdvertisement(advertisement.manufacturerData) }))
      .filter((entry) => entry.data.isBonecoDevice);
  }

  async findAdvertisement(): Promise<{ advertisement: BleAdvertisementLike; data: AdvertisementData }> {
    const advertisement = await this.ble.find(this.peripheralUuid, FIND_TIMEOUT_MS);
    return { advertisement, data: parseAdvertisement(advertisement.manufacturerData) };
  }

  /** Connect, authenticate with the stored key, run the work, disconnect. */
  run<T>(deviceKeyHex: string, work: (session: ConnectedSession) => Promise<T>): Promise<T> {
    if (!deviceKeyHex) return Promise.reject(new Error('No pairing key stored; repair the device'));
    return this.enqueue(async () => {
      const { peripheral, characteristics } = await this.connect();
      try {
        await this.authorize(characteristics, new AuthSession(deviceKeyHex), NORMAL_AUTH_TIMEOUT_MS);
        return await work(this.createSession(characteristics));
      } finally {
        await this.safeDisconnect(peripheral);
      }
    });
  }

  /**
   * First-time pairing. The W400 must be in pairing mode (power button held 7 s, LED flashes blue);
   * the user then confirms by pressing the power button once. Returns the new device key (hex).
   */
  pair(callbacks: PairingCallbacks): Promise<{ deviceKeyHex: string; name: string; info: DeviceInfo }> {
    return this.enqueue(async () => {
      const { peripheral, characteristics } = await this.connect();
      try {
        const authSession = new AuthSession();
        await this.authorize(characteristics, authSession, PAIRING_AUTH_TIMEOUT_MS, callbacks);
        const session = this.createSession(characteristics);
        const name = await session.readName();
        const info = await session.readInfo();
        return { deviceKeyHex: authSession.deviceKeyHex, name, info };
      } finally {
        await this.safeDisconnect(peripheral);
      }
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async connect(): Promise<{ peripheral: BlePeripheralLike; characteristics: Characteristics }> {
    const { advertisement } = await this.findAdvertisement();
    const peripheral = await advertisement.connect();
    try {
      const services = await peripheral.discoverAllServicesAndCharacteristics();
      return { peripheral, characteristics: await this.mapCharacteristics(services) };
    } catch (error) {
      await this.safeDisconnect(peripheral);
      throw error;
    }
  }

  private async mapCharacteristics(services: BleServiceLike[]): Promise<Characteristics> {
    const byUuid = new Map<string, BleCharacteristicLike>();
    for (const service of services) {
      const characteristics = service.characteristics && service.characteristics.length > 0
        ? service.characteristics
        : await service.discoverCharacteristics();
      for (const characteristic of characteristics) {
        byUuid.set(normalizeUuid(characteristic.uuid), characteristic);
      }
    }
    const pick = (uuid: string): BleCharacteristicLike => {
      const characteristic = byUuid.get(normalizeUuid(uuid));
      if (!characteristic) throw new Error(`Characteristic ${uuid} not found; is this a W400 (non-SMART)?`);
      return characteristic;
    };
    return {
      auth: pick(UUIDS.characteristicAuth),
      authAndService: pick(UUIDS.characteristicAuthAndService),
      state: pick(UUIDS.characteristicDeviceState),
      info: pick(UUIDS.characteristicDeviceInfo),
      name: pick(UUIDS.characteristicDeviceName),
    };
  }

  private createSession(characteristics: Characteristics): ConnectedSession {
    return {
      readRawState: () => characteristics.state.read(),
      readRawInfo: () => characteristics.info.read(),
      readState: async () => new DeviceState(await characteristics.state.read()),
      writeState: async (state: DeviceState) => {
        await characteristics.state.write(state.toBuffer());
      },
      readInfo: async () => parseDeviceInfo(await characteristics.info.read()),
      readName: async () => parseDeviceName(await characteristics.name.read()),
    };
  }

  /** Port of pyboneco BonecoClient.authorize(), with timeouts. */
  private async authorize(
    characteristics: Characteristics,
    authSession: AuthSession,
    timeoutMs: number,
    pairingCallbacks?: PairingCallbacks,
  ): Promise<void> {
    const pendingStates: AuthState[] = [];
    let wakeUp: (() => void) | undefined;
    authSession.onStateChange((state) => {
      pendingStates.push(state);
      wakeUp?.();
    });

    const deadline = Date.now() + timeoutMs;
    const nextState = async (): Promise<AuthState> => {
      while (pendingStates.length === 0) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`Authentication timed out in state ${AuthState[authSession.state]}`);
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

    let serviceSubscribed = false;
    await characteristics.auth.subscribeToNotifications((data) => authSession.handleAuthNotification(data));
    try {
      for (;;) {
        const state = await nextState();
        this.log('Auth state', AuthState[state]);
        switch (state) {
          case AuthState.AuthError:
            throw new Error('The W400 rejected authentication (key no longer valid? Repair the device)');
          case AuthState.GotNonce:
            if (!pairingCallbacks) throw new Error('The W400 asked for pairing; repair the device');
            await characteristics.authAndService.subscribeToNotifications(
              (data) => authSession.handleServiceNotification(data),
            );
            serviceSubscribed = true;
            await characteristics.auth.write(authSession.challengeResponse(0));
            break;
          case AuthState.ConfirmWaiting:
            pairingCallbacks?.onWaitingForButton();
            break;
          case AuthState.Confirmed:
            if (serviceSubscribed) {
              await characteristics.authAndService.unsubscribeFromNotifications();
              serviceSubscribed = false;
            }
            await characteristics.auth.write(authSession.keyRequestBuffer());
            break;
          case AuthState.GotDeviceKey:
            await characteristics.auth.write(authSession.challengeResponse(1));
            break;
          case AuthState.AuthSuccess:
            return;
          default:
            this.log('Unexpected auth state', state);
        }
      }
    } finally {
      authSession.onStateChange(() => undefined);
      if (serviceSubscribed) {
        await characteristics.authAndService.unsubscribeFromNotifications().catch(() => undefined);
      }
      await characteristics.auth.unsubscribeFromNotifications().catch(() => undefined);
    }
  }

  private async safeDisconnect(peripheral: BlePeripheralLike): Promise<void> {
    try {
      await peripheral.disconnect();
    } catch (error) {
      this.log('Disconnect failed (ignored):', error instanceof Error ? error.message : error);
    }
  }
}
