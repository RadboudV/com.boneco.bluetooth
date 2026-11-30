/*
 * Shared Homey driver for all BONECO Bluetooth drivers: pairing and repair.
 * Each driver's driver.ts only says which device family it handles.
 */

import Homey from 'homey';
import { AuthRejectedError, BonecoConnection, BleManagerLike, toDbm } from './connection';
import {
  DRIVER_ID_BY_FAMILY, DeviceFamily, modelForDeviceType, modelForLocalName, modelNumberForDeviceType,
} from './models';
import type BonecoDevice from './boneco-device';
import { KNOWN_KEYS_SETTING, maskKey } from './known-keys';

/** The parts of a Homey device the driver needs from devices of other drivers. */
interface AppDeviceLike {
  getData(): { id: string };
  getName(): string;
}

/** Minimal shape of a Homey pair/repair session. */
interface PairSessionLike {
  setHandler(event: string, handler: (data: any) => Promise<unknown>): void;
  emit(event: string, data?: unknown): Promise<unknown>;
}

interface DiscoveredDevice {
  peripheralUuid: string;
  address: string;
  name: string;
  pairingActive: boolean;
  rssi: number | null;
}

/**
 * The W400 stays in pairing mode only about 30-35 seconds after the LED starts flashing blue, then it
 * switches off (confirmed on hardware). Waiting longer is pointless - the device is gone and no longer
 * advertises - so give up at 30 seconds and let the retry loop re-prompt the button press, so the user
 * re-triggers pairing mode in sync with a fresh scan window instead of the app scanning a device that
 * has already powered off.
 */
const WAIT_FOR_PAIRING_MODE_MS = 30_000;
const PAIRING_MODE_SCAN_MS = 3_000;
/**
 * Max interval between advertisement-subscription updates while waiting for pairing mode. The device
 * advertises continuously in pairing mode, so a short rate still catches it within a second without a
 * flood; only used on Homeys with the 'ble-advertisements' feature (otherwise the scan loop runs).
 */
const PAIRING_MODE_SUBSCRIPTION_RATE_MS = 1_000;
/**
 * Homey often answers a scan at once from its cache (25 scans a second were logged); wait at least
 * this long between scans so waiting for pairing mode does not flood Homey's Bluetooth stack.
 */
const MIN_SCAN_INTERVAL_MS = 1_000;
/**
 * Accept the pairing flag from stored advertisements when no fresh one came in this long. Kept well
 * under WAIT_FOR_PAIRING_MODE_MS so the fallback still has time to pair inside the device's short window.
 */
const TRUST_STORED_ADVERTISEMENTS_AFTER_MS = 12_000;
const PAIRING_ATTEMPTS = 3;

/** Shown in the device list when a driver is asked for a model of another driver. */
const DRIVER_NAME_BY_FAMILY: Record<DeviceFamily, string> = {
  [DeviceFamily.Humidifier]: 'W400',
  [DeviceFamily.SimpleClimate]: 'H300 / H320 / H400 / H500 / H600',
  [DeviceFamily.TopClimate]: 'H700',
  [DeviceFamily.AirFan]: 'Fan F225 / F235 / X500',
};

/** Thrown when a pairing run is stopped because the dialog closed or a new pairing started. */
class PairingCancelledError extends Error {}

/**
 * Thrown when the device did not advertise pairing mode in time. The window is short and only the user
 * can re-open it (by holding the button), so this surfaces to the dialog's "Try again" instead of the
 * app retrying on its own.
 */
class PairingModeTimeoutError extends Error {}

/**
 * One pairing attempt sequence. Only one runs at a time in the whole app: the device accepts one
 * Bluetooth login at a time, and parallel runs on the same device (an old pairing dialog that kept
 * waiting for pairing mode, a second tap on Pair) make the device refuse the login of all of them.
 */
class PairingRun {
  private static nextNumber = 1;
  readonly number = PairingRun.nextNumber++;
  cancelled = false;
  connection?: BonecoConnection;
  finished: Promise<void> = Promise.resolve();

  /** Stop the run: it ends at its next check, and an open pairing connection is closed. */
  cancel(): void {
    this.cancelled = true;
    this.connection?.dispose().catch(() => undefined);
  }

  throwIfCancelled(): void {
    if (this.cancelled) throw new PairingCancelledError('Pairing was stopped');
  }
}

let activePairingRun: PairingRun | undefined;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default class BonecoDriver extends Homey.Driver {

  /** Device family this driver handles; overridden by each driver. */
  get family(): DeviceFamily {
    return DeviceFamily.Humidifier;
  }

  async onInit(): Promise<void> {
    this.log(`BONECO ${DRIVER_NAME_BY_FAMILY[this.family]} driver initialised`);
  }

  get ble(): BleManagerLike {
    return this.homey.ble as unknown as BleManagerLike;
  }

  async onPair(session: PairSessionLike): Promise<void> {
    this.registerPairHandlers(session);
  }

  async onRepair(session: PairSessionLike, device: BonecoDevice): Promise<void> {
    this.registerPairHandlers(session, device);
  }

  private knownKey(peripheralUuid: string): string | undefined {
    const keys = (this.homey.settings.get(KNOWN_KEYS_SETTING) ?? {}) as Record<string, string>;
    return keys[peripheralUuid];
  }

  private rememberKey(peripheralUuid: string, deviceKeyHex: string): void {
    if (!/^[0-9a-f]{32}$/i.test(deviceKeyHex)) return;
    const keys = (this.homey.settings.get(KNOWN_KEYS_SETTING) ?? {}) as Record<string, string>;
    if (keys[peripheralUuid] === deviceKeyHex) return;
    keys[peripheralUuid] = deviceKeyHex;
    this.homey.settings.set(KNOWN_KEYS_SETTING, keys);
    this.log(`Device key ${maskKey(deviceKeyHex)} remembered for ${peripheralUuid}`);
  }

  /** Devices of all BONECO drivers of this app (one Homey may have several of the same model). */
  private allAppDevices(): AppDeviceLike[] {
    return Object.values(this.homey.drivers.getDrivers()).flatMap((driver) => driver.getDevices());
  }

  /**
   * Whether a discovered device belongs in this driver's list: its advertised name is one of this
   * driver's models, or the name is unknown (then the device type is checked after pairing).
   */
  private isCandidate(localName: string | undefined): boolean {
    const model = modelForLocalName(localName);
    return !model || model.family === this.family;
  }

  /**
   * Shared by pairing and repair. The view calls:
   *   'discover'      -> list of devices in range
   *   'start_pairing' -> waits for pairing mode, pairs (with retries), returns the device to create (or repairs)
   * and listens to 'pairing_status' for progress messages.
   */
  private registerPairHandlers(session: PairSessionLike, repairDevice?: BonecoDevice): void {
    const sendStatus = (status: string, detail?: string) => {
      session.emit('pairing_status', { status, detail }).catch(() => undefined);
    };

    session.setHandler('discover', async (): Promise<DiscoveredDevice[]> => {
      let totalAdvertisements = 0;
      const found = await BonecoConnection.discoverDevices(this.ble, undefined, (total) => {
        totalAdvertisements = total;
      });
      const bonecoNames = found.map(({ advertisement, data }) => `${advertisement.localName ?? '?'} ${advertisement.address}${data.pairingActive ? ' (pairing mode)' : ''}`);
      // The total tells "Homey's Bluetooth sees nothing at all" apart from "the BONECO device is silent".
      this.log(`Search: ${totalAdvertisements} Bluetooth device(s), ${found.length} BONECO${bonecoNames.length ? `: ${bonecoNames.join(', ')}` : ''}`);
      const pairedUuids = new Set(this.allAppDevices().map((device) => device.getData().id));
      return found
        .filter(({ advertisement }) => (repairDevice
          ? advertisement.uuid === repairDevice.getData().id
          : !pairedUuids.has(advertisement.uuid) && this.isCandidate(advertisement.localName)))
        .map(({ advertisement, data }) => {
          const model = modelForLocalName(advertisement.localName);
          return {
            peripheralUuid: advertisement.uuid,
            address: advertisement.address,
            name: `BONECO ${model?.productName ?? (advertisement.localName || '?')}`,
            pairingActive: data.pairingActive,
            rssi: toDbm(advertisement.rssi),
          };
        });
    });

    let sessionRun: PairingRun | undefined;
    // The dialog was closed: stop its pairing instead of letting it wait for pairing mode in the background.
    session.setHandler('disconnect', async () => {
      if (sessionRun && !sessionRun.cancelled) {
        this.log(`Pairing ${sessionRun.number}: dialog closed, stopping`);
        sessionRun.cancel();
      }
    });

    /** Outcome of this dialog's last pairing run, for a view that missed the pairing_done/failed event. */
    let sessionOutcome: { state: 'running' | 'done' | 'failed'; result?: unknown; message?: string } | undefined;
    let sessionStarts = 0;
    session.setHandler('get_pairing_outcome', async () => sessionOutcome ?? null);

    /*
     * start_pairing answers at once and pairs in the background: the view's call to a handler times out
     * long before a pairing that waits for pairing mode and the button press is done. The view then
     * thought pairing had failed (and offered to retry, starting a second run) while the first run still
     * went on, and a successful run had nobody left to create the device. The outcome now comes as a
     * pairing_done / pairing_failed event, and can also be asked with get_pairing_outcome.
     */
    session.setHandler('start_pairing', async (selected: DiscoveredDevice) => {
      sessionOutcome = { state: 'running' };
      const startNumber = ++sessionStarts;
      const runPromise = this.runPairing(selected, repairDevice, sendStatus, (run) => {
        sessionRun = run;
      });
      runPromise.then((result) => {
        sessionOutcome = { state: 'done', result };
        session.emit('pairing_done', result).catch(() => undefined);
      }, (error) => {
        const message = errorMessage(error);
        // An older run of this dialog that ends after a newer one started must not report over it.
        if (startNumber !== sessionStarts) return;
        sessionOutcome = { state: 'failed', message };
        this.log('Pairing failed:', message);
        session.emit('pairing_failed', { message }).catch(() => undefined);
      });
      return { started: true };
    });
  }

  /** One pairing run: stops a previous run, waits for pairing mode, pairs, and returns the device to create. */
  private async runPairing(
    selected: DiscoveredDevice,
    repairDevice: BonecoDevice | undefined,
    sendStatus: (status: string, detail?: string) => void,
    onRunCreated: (run: PairingRun) => void,
  ): Promise<unknown> {
    {
      const previousRun = activePairingRun;
      const run = new PairingRun();
      onRunCreated(run);
      activePairingRun = run;
      if (previousRun && !previousRun.cancelled) {
        this.log(`Pairing ${run.number}: stopping pairing ${previousRun.number} first`);
        previousRun.cancel();
      }
      // Wait until the previous run has closed its connection before connecting again.
      await previousRun?.finished;
      let markFinished = () => undefined as void;
      run.finished = new Promise<void>((resolve) => {
        markFinished = resolve;
      });

      // Stop the device's own polling so it does not compete for the single Bluetooth connection.
      if (repairDevice) await repairDevice.releaseConnection();
      const connection = new BonecoConnection(this.ble, selected.peripheralUuid, (...args: unknown[]) => this.log(`Pairing ${run.number}:`, ...args));
      connection.deviceFamily = this.family;
      connection.deviceLabel = repairDevice?.modelLabel ?? 'BONECO device';
      run.connection = connection;
      try {
        // Step 1: a key received before (earlier pairing, deleted device, or a pairing that got the key
        // but failed afterwards) adds the device without pairing mode. Step 2, when that fails: pairing.
        const result = await this.addWithKnownKey(run, connection, selected.peripheralUuid, sendStatus)
          ?? await this.pairWithRetries(run, connection, selected.peripheralUuid, sendStatus);
        this.rememberKey(selected.peripheralUuid, result.deviceKeyHex);
        this.checkDeviceType(result.info.deviceType);

        if (repairDevice) {
          await repairDevice.onRepaired(result.deviceKeyHex);
          return { repaired: true };
        }
        return {
          name: this.uniqueDeviceName(result.info.deviceType, result.name),
          data: { id: selected.peripheralUuid },
          store: { deviceKey: result.deviceKeyHex, address: selected.address, deviceType: result.info.deviceType },
          settings: {
            model: modelNumberForDeviceType(result.info.deviceType) ?? '?',
            firmware_version: result.info.softwareVersion,
            hardware_version: result.info.hardwareVersion,
            serial_number: String(result.info.serialNumber),
            bluetooth_address: selected.address,
          },
        };
      } catch (error) {
        if (repairDevice) await repairDevice.resumeAfterFailedRepair();
        if (error instanceof PairingCancelledError || run.cancelled) {
          throw new Error(this.homey.__('pair.cancelled'));
        }
        throw error;
      } finally {
        await connection.dispose().catch(() => undefined);
        if (activePairingRun === run) activePairingRun = undefined;
        markFinished();
      }
    }
  }

  /**
   * Refuse a model of another driver (its state is read differently). An unknown device type is
   * accepted with a warning: it may be a newer model of the same family.
   */
  private checkDeviceType(deviceType: number): void {
    const model = modelForDeviceType(deviceType);
    if (!model) {
      this.log(`Warning: device type ${deviceType} is not a known BONECO model; treating it as ${this.family}`);
      return;
    }
    if (model.family !== this.family) {
      throw new Error(`This is a BONECO ${model.productId}. Add it as "${DRIVER_NAME_BY_FAMILY[model.family]}" `
        + `(driver ${DRIVER_ID_BY_FAMILY[model.family]}) instead.`);
    }
  }

  /**
   * "BONECO <model>", plus the name stored in the device when it is not just the model,
   * plus " 2", " 3", ... when another device of the app already has that name.
   */
  private uniqueDeviceName(deviceType: number, storedName: string): string {
    const modelNumber = modelNumberForDeviceType(deviceType) ?? DRIVER_NAME_BY_FAMILY[this.family];
    const trimmedName = storedName.trim();
    const nameAddsSomething = trimmedName !== ''
      && !trimmedName.toUpperCase().includes(modelNumber.toUpperCase())
      && !modelForLocalName(trimmedName);
    const baseName = nameAddsSomething ? `BONECO ${modelNumber} ${trimmedName}` : `BONECO ${modelNumber}`;
    const usedNames = new Set(this.allAppDevices().map((device) => device.getName()));
    if (!usedNames.has(baseName)) return baseName;
    for (let number = 2; ; number++) {
      const candidate = `${baseName} ${number}`;
      if (!usedNames.has(candidate)) return candidate;
    }
  }

  /**
   * A device this app received a key from before (an earlier pairing, a deleted device, or a pairing that
   * got the key but then failed) is added with a normal login: no pairing mode or button press needed.
   * Returns undefined when there is no known key or the device refuses it; pairing then follows.
   */
  private async addWithKnownKey(
    run: PairingRun,
    connection: BonecoConnection,
    peripheralUuid: string,
    sendStatus: (status: string, detail?: string) => void,
  ): Promise<{ deviceKeyHex: string; name: string; info: { deviceType: number; softwareVersion: string; hardwareVersion: string; serialNumber: number } } | undefined> {
    const knownKey = this.knownKey(peripheralUuid);
    if (!knownKey) {
      this.log(`Pairing ${run.number}: no saved key for this device, pairing`);
      return undefined;
    }
    this.log(`Pairing ${run.number}: trying the saved key ${maskKey(knownKey)} first`);
    run.throwIfCancelled();
    sendStatus('known_key');
    try {
      const result = await connection.loginWithKnownKey(knownKey);
      this.log(`Pairing ${run.number}: added with the key received earlier (no pairing mode needed)`);
      return result;
    } catch (error) {
      if (run.cancelled) throw new PairingCancelledError('Pairing was stopped');
      this.log(`Pairing ${run.number}: login with the key received earlier failed, pairing instead:`, errorMessage(error));
      sendStatus('known_key_failed');
      return undefined;
    }
  }

  private async pairWithRetries(
    run: PairingRun,
    connection: BonecoConnection,
    peripheralUuid: string,
    sendStatus: (status: string, detail?: string) => void,
  ): Promise<{ deviceKeyHex: string; name: string; info: { deviceType: number; softwareVersion: string; hardwareVersion: string; serialNumber: number } }> {
    // The retries here are for failures that happen while the device is confirmed in pairing mode (the
    // connect/login timing coin-flip within its short window): those are worth an immediate retry. A
    // pairing-mode timeout is different - the window closed and only the user can re-open it - so that
    // breaks out of the loop and surfaces to the dialog's "Try again" instead of the app looping on its own.
    let lastError: unknown;
    for (let attempt = 1; attempt <= PAIRING_ATTEMPTS; attempt++) {
      run.throwIfCancelled();
      try {
        await this.waitForPairingMode(run, connection, sendStatus);
        run.throwIfCancelled();
        sendStatus('connecting');
        let receivedKey: string | undefined;
        try {
          return await connection.pair({
            onWaitingForButton: () => sendStatus('press_button'),
            onDeviceKey: (deviceKeyHex) => {
              receivedKey = deviceKeyHex;
              this.rememberKey(peripheralUuid, deviceKeyHex);
            },
          });
        } catch (pairError) {
          // The device sent its key but refused the login that followed (seen 17:13 and 18:04): a normal
          // login with that key on a fresh connection works without pairing mode.
          if (!receivedKey || run.cancelled) throw pairError;
          this.log(`Pairing ${run.number}: login after pairing failed, trying a normal login with the received key`);
          run.throwIfCancelled();
          return await connection.loginWithKnownKey(receivedKey);
        }
      } catch (error) {
        if (run.cancelled) throw new PairingCancelledError('Pairing was stopped');
        if (error instanceof AuthRejectedError) {
          // The W400 refused the pairing. Its LED keeps flashing blue, but holding the button again does not
          // help: only switching it off and on (then 7 s) starts a pairing it accepts. Stop here and tell the user,
          // instead of retrying on the (stale) pairing flag Homey reports about 25 s later.
          this.log(`Pairing ${run.number}: attempt ${attempt} refused:`, errorMessage(error));
          throw new Error(this.homey.__('pair.refused_power_cycle'));
        }
        if (error instanceof PairingModeTimeoutError) {
          // The device left pairing mode (it stays in it only ~30 s). Another 30 s scan would just watch a
          // powered-off device: only the user can put it back into pairing mode. Stop and let the dialog
          // show "Try again" so the user re-triggers it in their own time, instead of retrying on our own.
          this.log(`Pairing ${run.number}: attempt ${attempt} timed out waiting for pairing mode; asking the user to retry`);
          throw error;
        }
        lastError = error;
        this.log(`Pairing ${run.number}: attempt ${attempt} failed:`, errorMessage(error));
        if (attempt < PAIRING_ATTEMPTS) {
          sendStatus('retrying', errorMessage(error));
          await new Promise((resolve) => this.homey.setTimeout(resolve, 1500));
        }
      }
    }
    throw lastError;
  }

  /**
   * Whether to use the advertisement subscription: the BLE manager must offer it, and - when Homey
   * exposes hasFeature - the 'ble-advertisements' feature must be present. hasFeature is not in the SDK's
   * TypeScript types and is absent on older Homeys, so it is read defensively; when it cannot be read, the
   * decision falls back to whether the subscribe/unsubscribe methods exist (they are only present when the
   * feature is), and any failure in the subscription path itself drops back to scanning.
   */
  private canSubscribeToAdvertisements(connection: BonecoConnection): boolean {
    if (!connection.supportsAdvertisementSubscription()) return false;
    const homey = this.homey as unknown as { hasFeature?: (feature: string) => boolean };
    if (typeof homey.hasFeature !== 'function') return true;
    try {
      return homey.hasFeature('ble-advertisements');
    } catch {
      return true;
    }
  }

  /**
   * Wait until the device advertises pairing mode. On Homeys that support advertisement subscriptions
   * ('ble-advertisements'), a push subscription is used: it delivers only live advertisements, so the
   * pairing flag and RSSI are current (no stored copies) and it does not hammer the radio with scans.
   * Everywhere else, and if the subscription cannot be started, it falls back to short repeated scans.
   */
  private async waitForPairingMode(
    run: PairingRun,
    connection: BonecoConnection,
    sendStatus: (status: string, detail?: string) => void,
  ): Promise<void> {
    if (this.canSubscribeToAdvertisements(connection)) {
      try {
        await this.waitForPairingModeBySubscription(run, connection, sendStatus);
        return;
      } catch (error) {
        // A timeout, a cancel, or a detected pairing mode are real outcomes: pass them on unchanged.
        if (error instanceof PairingModeTimeoutError || error instanceof PairingCancelledError) throw error;
        // Only a failure to start/keep the subscription itself falls through to scanning.
        this.log(`Pairing ${run.number}: advertisement subscription unavailable (${errorMessage(error)}); scanning instead`);
      }
    }
    await this.waitForPairingModeByScanning(run, connection, sendStatus);
  }

  /** Push subscription: resolves on the first live advertisement that shows pairing mode. */
  private waitForPairingModeBySubscription(
    run: PairingRun,
    connection: BonecoConnection,
    sendStatus: (status: string, detail?: string) => void,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let stop: (() => Promise<void>) | undefined;
      let timeoutTimer: ReturnType<typeof this.homey.setTimeout>;
      let cancelTimer: ReturnType<typeof this.homey.setTimeout>;
      const counts = { updates: 0, pairingFlag: 0 };

      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        this.homey.clearTimeout(timeoutTimer);
        this.homey.clearTimeout(cancelTimer);
        if (stop) void stop();
        if (error) reject(error); else resolve();
      };

      timeoutTimer = this.homey.setTimeout(() => {
        this.log(`Pairing ${run.number}: no pairing mode via subscription after ${WAIT_FOR_PAIRING_MODE_MS / 1_000}s `
          + `(${counts.updates} updates, pairing flag ${counts.pairingFlag}x)`);
        finish(new PairingModeTimeoutError(this.homey.__('pair.pairing_mode_timeout')));
      }, WAIT_FOR_PAIRING_MODE_MS);
      // The subscription may deliver nothing if the device is off, so poll the run's cancel flag too.
      const pollCancel = (): void => {
        if (settled) return;
        if (run.cancelled) {
          finish(new PairingCancelledError('Pairing was stopped'));
          return;
        }
        cancelTimer = this.homey.setTimeout(pollCancel, 500);
      };
      cancelTimer = this.homey.setTimeout(pollCancel, 500);

      sendStatus('waiting_for_pairing_mode');

      connection.subscribeToAdvertisements((data) => {
        counts.updates++;
        if (data.pairingActive) counts.pairingFlag++;
        if (run.cancelled) {
          finish(new PairingCancelledError('Pairing was stopped'));
          return;
        }
        if (data.pairingActive) {
          this.log(`Pairing ${run.number}: pairing mode detected (advertisement subscription, rssi ${data.rssiDbm ?? '?'})`);
          finish();
        }
      }, PAIRING_MODE_SUBSCRIPTION_RATE_MS).then((unsubscribe) => {
        stop = unsubscribe;
        // Timed out or cancelled before the subscription came up: stop it straight away.
        if (settled) void unsubscribe();
      }, (error) => {
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /** Short repeated scans until the device advertises pairing mode (fallback when no subscription). */
  private async waitForPairingModeByScanning(
    run: PairingRun,
    connection: BonecoConnection,
    sendStatus: (status: string, detail?: string) => void,
  ): Promise<void> {
    const startedAt = Date.now();
    const deadline = startedAt + WAIT_FOR_PAIRING_MODE_MS;
    let announced = false;
    let freshAdvertisementSeen = false;
    // Diagnostics: does Homey see the device at all while we wait? Summarised every 10 seconds.
    const scanCounts = { scans: 0, seen: 0, fresh: 0, pairingFlag: 0 };
    let lastSummaryAt = startedAt;
    while (Date.now() < deadline) {
      run.throwIfCancelled();
      if (Date.now() - lastSummaryAt >= 10_000) {
        this.log(`Pairing ${run.number}: waiting for pairing mode, ${scanCounts.scans} scans: device seen ${scanCounts.seen}x `
          + `(${scanCounts.fresh}x fresh), pairing flag ${scanCounts.pairingFlag}x`);
        lastSummaryAt = Date.now();
      }
      const scanStartedAt = Date.now();
      try {
        const data = await connection.scanForDevice(PAIRING_MODE_SCAN_MS);
        scanCounts.scans++;
        if (data) scanCounts.seen++;
        if (data?.fresh) scanCounts.fresh++;
        if (data?.pairingActive) scanCounts.pairingFlag++;
        if (data?.fresh) freshAdvertisementSeen = true;
        // Only trust the pairing flag of a fresh advertisement: a stored copy may still show an
        // old pairing mode (or miss a new one). If Homey returns no fresh advertisement at all for
        // a while, fall back to the stored ones rather than never pairing.
        const trustStored = !freshAdvertisementSeen && Date.now() - startedAt > TRUST_STORED_ADVERTISEMENTS_AFTER_MS;
        if (data?.pairingActive && (data.fresh || trustStored)) {
          this.log(`Pairing ${run.number}: pairing mode detected (${data.fresh ? 'fresh' : 'stored'} advertisement)`);
          return;
        }
      } catch (error) {
        this.log('Scan while waiting for pairing mode failed:', errorMessage(error));
        await new Promise((resolve) => this.homey.setTimeout(resolve, 1000));
      }
      if (!announced) {
        sendStatus('waiting_for_pairing_mode');
        announced = true;
      }
      const scanDurationMs = Date.now() - scanStartedAt;
      if (scanDurationMs < MIN_SCAN_INTERVAL_MS) {
        await new Promise((resolve) => this.homey.setTimeout(resolve, MIN_SCAN_INTERVAL_MS - scanDurationMs));
      }
    }
    throw new PairingModeTimeoutError(this.homey.__('pair.pairing_mode_timeout'));
  }

}
