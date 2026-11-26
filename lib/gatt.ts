/*
 * Service and characteristic discovery for one W400 connection.
 *
 * The W400 drops a connection that has not started the login within about 5 seconds, and
 * Homey's discoverAllServicesAndCharacteristics() takes 3.7–5 s for the W400. So only the login
 * service is discovered first; the data service and the Device Information Service follow after
 * the login, and only when needed.
 */

import { BluetoothModuleInfo, DEVICE_INFORMATION_CHARACTERISTICS, UUIDS, normalizeUuid } from './protocol';
import type {
  BleCharacteristicLike, BlePeripheralLike, BleServiceLike, Logger,
} from './connection';

export interface AuthCharacteristics {
  auth: BleCharacteristicLike;
  authAndService: BleCharacteristicLike;
}

export interface DataCharacteristics {
  state: BleCharacteristicLike;
  info: BleCharacteristicLike;
  name: BleCharacteristicLike;
}

export type ModuleInfoCharacteristics = Partial<Record<keyof BluetoothModuleInfo, BleCharacteristicLike>>;

const DEVICE_INFORMATION_SERVICE = '180a';

/**
 * Characteristics remembered across connections of one W400 (by normalised UUID).
 * Cleared when using them failed, so the next connection discovers again.
 */
export class KnownCharacteristics {
  private readonly byUuid = new Map<string, BleCharacteristicLike>();

  get(uuid: string): BleCharacteristicLike | undefined {
    return this.byUuid.get(normalizeUuid(uuid));
  }

  hasAll(uuids: string[]): boolean {
    return uuids.every((uuid) => this.byUuid.has(normalizeUuid(uuid)));
  }

  remember(characteristic: BleCharacteristicLike): void {
    this.byUuid.set(normalizeUuid(characteristic.uuid), characteristic);
  }

  clear(): void {
    this.byUuid.clear();
  }

  get size(): number {
    return this.byUuid.size;
  }
}

export class GattAccess {
  private readonly discoveredServices = new Set<string>();
  private fullDiscoveryDone = false;
  /** True when the login characteristics came from an earlier connection (no discovery). */
  usedKnownCharacteristics = false;

  constructor(
    private readonly peripheral: BlePeripheralLike,
    private readonly stepTimeoutMs: number,
    private readonly log: Logger,
    private readonly withTimeout: <T>(promise: Promise<T>, timeoutMs: number, what: string) => Promise<T>,
    private readonly characteristics: KnownCharacteristics = new KnownCharacteristics(),
  ) {}

  async authCharacteristics(): Promise<AuthCharacteristics> {
    if (this.characteristics.hasAll([UUIDS.characteristicAuth, UUIDS.characteristicAuthAndService])) {
      this.usedKnownCharacteristics = true;
      this.log('Using the login characteristics of the previous connection');
    } else {
      await this.discoverService(UUIDS.serviceAppAuth);
    }
    return {
      auth: this.require(UUIDS.characteristicAuth),
      authAndService: this.require(UUIDS.characteristicAuthAndService),
    };
  }

  async dataCharacteristics(): Promise<DataCharacteristics> {
    const dataUuids = [UUIDS.characteristicDeviceState, UUIDS.characteristicDeviceInfo, UUIDS.characteristicDeviceName];
    if (!this.characteristics.hasAll(dataUuids)) await this.discoverService(UUIDS.serviceDeviceState);
    return {
      state: this.require(UUIDS.characteristicDeviceState),
      info: this.require(UUIDS.characteristicDeviceInfo),
      name: this.require(UUIDS.characteristicDeviceName),
    };
  }

  /** The Device Information Service is optional: missing characteristics are left out. */
  async moduleInfoCharacteristics(): Promise<ModuleInfoCharacteristics> {
    try {
      await this.discoverService(DEVICE_INFORMATION_SERVICE);
    } catch (error) {
      this.log('Device Information Service not available:', error instanceof Error ? error.message : error);
    }
    const result: ModuleInfoCharacteristics = {};
    for (const [field, uuid] of Object.entries(DEVICE_INFORMATION_CHARACTERISTICS)) {
      const characteristic = this.characteristics.get(uuid);
      if (characteristic) result[field as keyof BluetoothModuleInfo] = characteristic;
    }
    return result;
  }

  private require(uuid: string): BleCharacteristicLike {
    const characteristic = this.characteristics.get(uuid);
    if (!characteristic) throw new Error(`Characteristic ${uuid} not found; is this a W400 (non-SMART)?`);
    return characteristic;
  }

  /** Discover one service and its characteristics; falls back to a full discovery when needed. */
  private async discoverService(serviceUuid: string): Promise<void> {
    const wanted = normalizeUuid(serviceUuid);
    if (this.discoveredServices.has(wanted) || this.fullDiscoveryDone) return;
    const startedAt = Date.now();

    let services: BleServiceLike[] = [];
    if (typeof this.peripheral.discoverServices === 'function') {
      services = await this.withTimeout(
        this.peripheral.discoverServices([wanted]), this.stepTimeoutMs, `Discovering service ${wanted}`,
      );
    }
    // Asked for one service: accept the single answer even if Homey spells its UUID differently.
    const service = services.find((candidate) => normalizeUuid(candidate.uuid) === wanted)
      ?? (services.length === 1 ? services[0] : undefined);

    if (service) {
      const characteristics = service.characteristics && service.characteristics.length > 0
        ? service.characteristics
        : await this.withTimeout(service.discoverCharacteristics(), this.stepTimeoutMs, `Discovering ${wanted} characteristics`);
      this.remember(characteristics);
      this.discoveredServices.add(wanted);
      this.log(`Service ${wanted.slice(0, 8)} ready after ${Date.now() - startedAt} ms`);
      return;
    }

    // Targeted discovery not supported or not matching: discover everything once (slow).
    const allServices = await this.withTimeout(
      this.peripheral.discoverAllServicesAndCharacteristics(), this.stepTimeoutMs, 'Service discovery',
    );
    for (const candidate of allServices) {
      this.remember(candidate.characteristics ?? []);
      this.discoveredServices.add(normalizeUuid(candidate.uuid));
    }
    this.fullDiscoveryDone = true;
    this.log(`Full service discovery took ${Date.now() - startedAt} ms (${allServices.length} services)`);
  }

  private remember(characteristics: BleCharacteristicLike[]): void {
    for (const characteristic of characteristics) {
      this.characteristics.remember(characteristic);
    }
  }
}
