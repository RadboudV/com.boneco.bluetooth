/*
 * Service and characteristic discovery for one W400 connection.
 *
 * The W400 drops a connection that has not started the login within about 5 seconds, and
 * Homey's discoverAllServicesAndCharacteristics() takes 3.7–5 s for the W400. So only the login
 * service is discovered first (via getService(uuid) when available, a targeted single-service query);
 * the data service and the Device Information Service follow after the login, and only when needed.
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
 * Characteristics found on this connection (by normalised UUID).
 * Not reused across connections: on Homey they only work on the connection that discovered them
 * (a reused one fails at once with "Not connected").
 */
class KnownCharacteristics {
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

}

export class GattAccess {
  private readonly discoveredServices = new Set<string>();
  private fullDiscoveryDone = false;
  constructor(
    private readonly peripheral: BlePeripheralLike,
    private readonly stepTimeoutMs: number,
    private readonly log: Logger,
    private readonly withTimeout: <T>(promise: Promise<T>, timeoutMs: number, what: string) => Promise<T>,
  ) {}

  private readonly characteristics = new KnownCharacteristics();

  /**
   * @param timeoutMs deadline for the login-service discovery. During connect+login a short deadline is
   * used so a slow connect (which would miss the W400's ~5 s login window anyway) fails fast and the
   * caller can retry, instead of waiting out the full step timeout.
   */
  async authCharacteristics(timeoutMs?: number): Promise<AuthCharacteristics> {
    // Fail fast with a single targeted lookup: if the first GATT request is slow, this connect has
    // already lost the login window, so there is no point cascading to a full (equally slow) discovery.
    await this.discoverService(UUIDS.serviceAppAuth, { timeoutMs, failFast: timeoutMs !== undefined });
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
    if (!characteristic) throw new Error(`Characteristic ${uuid} not found; is this a supported BONECO device (non-SMART)?`);
    return characteristic;
  }

  /** Discover one service and its characteristics; falls back to a full discovery when needed. */
  private async discoverService(
    serviceUuid: string,
    options: { timeoutMs?: number; failFast?: boolean } = {},
  ): Promise<void> {
    const wanted = normalizeUuid(serviceUuid);
    if (this.discoveredServices.has(wanted) || this.fullDiscoveryDone) return;
    const timeoutMs = options.timeoutMs ?? this.stepTimeoutMs;
    const failFast = options.failFast ?? false;
    const startedAt = Date.now();

    // Prefer getService(uuid): a targeted single-service query. discoverServices([uuid]) is only a filter,
    // and on some Homey versions it discovers all services first and filters afterwards, which is slower.
    // In failFast mode a timeout on getService aborts the whole attempt (the warm-up is too slow), instead
    // of falling through to discoverServices and a full discovery and paying the deadline again each time.
    let service = await this.findSingleService(wanted, timeoutMs, failFast);
    let how = service ? 'getService' : '';

    if (!service && typeof this.peripheral.discoverServices === 'function') {
      const services = await this.withTimeout(
        this.peripheral.discoverServices([wanted]), timeoutMs, `Discovering service ${wanted}`,
      );
      service = services.find((candidate) => normalizeUuid(candidate.uuid) === wanted)
        ?? (services.length === 1 ? services[0] : undefined);
      if (service) how = 'discoverServices';
    }
    const serviceMs = Date.now() - startedAt;

    if (service) {
      const charsStartedAt = Date.now();
      const characteristics = service.characteristics && service.characteristics.length > 0
        ? service.characteristics
        : await this.withTimeout(service.discoverCharacteristics(), timeoutMs, `Discovering ${wanted} characteristics`);
      this.remember(characteristics);
      this.discoveredServices.add(wanted);
      this.log(`Service ${wanted.slice(0, 8)} ready after ${Date.now() - startedAt} ms `
        + `(${how}: service ${serviceMs} ms, characteristics ${Date.now() - charsStartedAt} ms)`);
      return;
    }

    // Full discovery is reached only when the targeted methods returned fast without the service, or
    // are absent: a targeted-method TIMEOUT already aborted above (in failFast), so the warm-up is not
    // paid twice. On an old Homey with only full discovery, this remains the single timed attempt.
    // Neither targeted path returned the service: discover everything once (slow).
    const allServices = await this.withTimeout(
      this.peripheral.discoverAllServicesAndCharacteristics(), timeoutMs, 'Service discovery',
    );
    for (const candidate of allServices) {
      this.remember(candidate.characteristics ?? []);
      this.discoveredServices.add(normalizeUuid(candidate.uuid));
    }
    this.fullDiscoveryDone = true;
    this.log(`Full service discovery took ${Date.now() - startedAt} ms (${allServices.length} services)`);
  }

  /** Targeted single-service discovery via getService(uuid), when Homey offers it. */
  private async findSingleService(wanted: string, timeoutMs: number, failFast: boolean): Promise<BleServiceLike | undefined> {
    if (typeof this.peripheral.getService !== 'function') return undefined;
    try {
      const service = await this.withTimeout(
        Promise.resolve(this.peripheral.getService(wanted)), timeoutMs, `Getting service ${wanted}`,
      );
      if (service && normalizeUuid(service.uuid) === wanted) return service;
      return undefined;
    } catch (error) {
      // In failFast mode a slow getService means the connect lost the login window: abort, do not
      // fall back (discoverServices would be just as slow). Otherwise fall through to discovery.
      if (failFast) throw error;
      this.log(`getService(${wanted.slice(0, 8)}) failed, falling back to discovery:`,
        error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  private remember(characteristics: BleCharacteristicLike[]): void {
    for (const characteristic of characteristics) {
      this.characteristics.remember(characteristic);
    }
  }
}
