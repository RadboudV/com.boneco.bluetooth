import Homey from 'homey';
import { AuthRejectedError, BonecoConnection, BleManagerLike, toDbm } from '../../lib/connection';
import { W400_DEVICE_TYPES } from '../../lib/protocol';
import type BonecoW400Device from './device';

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

const WAIT_FOR_PAIRING_MODE_MS = 90_000;
const PAIRING_MODE_SCAN_MS = 3_000;
/** Accept the pairing flag from stored advertisements when no fresh one came in this long. */
const TRUST_STORED_ADVERTISEMENTS_AFTER_MS = 30_000;
const PAIRING_ATTEMPTS = 3;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

module.exports = class BonecoW400Driver extends Homey.Driver {

  async onInit(): Promise<void> {
    this.registerFlowCards();
    this.log('BONECO W400 driver initialised');
  }

  get ble(): BleManagerLike {
    return this.homey.ble as unknown as BleManagerLike;
  }

  private registerFlowCards(): void {
    const deviceOf = (args: { device: BonecoW400Device }) => args.device;

    this.homey.flow.getConditionCard('water_tank_is_empty')
      .registerRunListener(async (args) => deviceOf(args).getCapabilityValue('boneco_alarm_no_water') === true);
    this.homey.flow.getConditionCard('mode_is')
      .registerRunListener(async (args) => deviceOf(args).getCapabilityValue('boneco_mode') === args.mode);

    // Target humidity uses Homey's own target_humidity cards.
    this.homey.flow.getActionCard('set_mode')
      .registerRunListener(async (args) => deviceOf(args).applyChanges({ boneco_mode: args.mode }));
    this.homey.flow.getActionCard('set_fan_level')
      .registerRunListener(async (args) => deviceOf(args).applyChanges({ boneco_fan_level: args.level }));
    this.homey.flow.getActionCard('reset_cleaning_reminder')
      .registerRunListener(async (args) => deviceOf(args).resetReminder('cleaning'));
    this.homey.flow.getActionCard('reset_iss_reminder')
      .registerRunListener(async (args) => deviceOf(args).resetReminder('iss'));
  }

  async onPair(session: PairSessionLike): Promise<void> {
    this.registerPairHandlers(session);
  }

  async onRepair(session: PairSessionLike, device: BonecoW400Device): Promise<void> {
    this.registerPairHandlers(session, device);
  }

  /**
   * Shared by pairing and repair. The view calls:
   *   'discover'      -> list of W400s in range
   *   'start_pairing' -> waits for pairing mode, pairs (with retries), returns the device to create (or repairs)
   * and listens to 'pairing_status' for progress messages.
   */
  private registerPairHandlers(session: PairSessionLike, repairDevice?: BonecoW400Device): void {
    const sendStatus = (status: string, detail?: string) => {
      session.emit('pairing_status', { status, detail }).catch(() => undefined);
    };

    session.setHandler('discover', async (): Promise<DiscoveredDevice[]> => {
      const found = await BonecoConnection.discoverDevices(this.ble);
      const pairedUuids = new Set(this.getDevices().map((device) => device.getData().id));
      return found
        .filter(({ advertisement }) => (repairDevice
          ? advertisement.uuid === repairDevice.getData().id
          : !pairedUuids.has(advertisement.uuid)))
        .map(({ advertisement, data }) => ({
          peripheralUuid: advertisement.uuid,
          address: advertisement.address,
          name: advertisement.localName || 'BONECO',
          pairingActive: data.pairingActive,
          rssi: toDbm(advertisement.rssi),
        }));
    });

    session.setHandler('start_pairing', async (selected: DiscoveredDevice) => {
      // Stop the device's own polling so it does not compete for the single Bluetooth connection.
      if (repairDevice) await repairDevice.releaseConnection();
      const connection = new BonecoConnection(this.ble, selected.peripheralUuid, this.log.bind(this));
      try {
        const result = await this.pairWithRetries(connection, sendStatus);
        if (!W400_DEVICE_TYPES.includes(result.info.deviceType)) {
          this.log(`Warning: device type ${result.info.deviceType} is not a known W400 type`);
        }

        if (repairDevice) {
          await repairDevice.onRepaired(result.deviceKeyHex);
          return { repaired: true };
        }
        return {
          name: result.name ? `BONECO ${result.name}` : 'BONECO W400',
          data: { id: selected.peripheralUuid },
          store: { deviceKey: result.deviceKeyHex, address: selected.address },
          settings: {
            firmware_version: result.info.softwareVersion,
            hardware_version: result.info.hardwareVersion,
            serial_number: String(result.info.serialNumber),
            bluetooth_address: selected.address,
          },
        };
      } catch (error) {
        if (repairDevice) await repairDevice.resumeAfterFailedRepair();
        throw error;
      } finally {
        await connection.dispose();
      }
    });
  }

  private async pairWithRetries(
    connection: BonecoConnection,
    sendStatus: (status: string, detail?: string) => void,
  ): Promise<{ deviceKeyHex: string; name: string; info: { deviceType: number; softwareVersion: string; hardwareVersion: string; serialNumber: number } }> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= PAIRING_ATTEMPTS; attempt++) {
      try {
        await this.waitForPairingMode(connection, sendStatus);
        sendStatus('connecting');
        return await connection.pair({ onWaitingForButton: () => sendStatus('press_button') });
      } catch (error) {
        lastError = error;
        this.log(`Pairing attempt ${attempt} failed:`, errorMessage(error));
        if (attempt < PAIRING_ATTEMPTS) {
          sendStatus(error instanceof AuthRejectedError ? 'retry_pairing_mode' : 'retrying', errorMessage(error));
          await new Promise((resolve) => this.homey.setTimeout(resolve, 1500));
        }
      }
    }
    throw lastError;
  }

  /** Short repeated scans until the W400 advertises pairing mode (power button held for 7 s). */
  private async waitForPairingMode(
    connection: BonecoConnection,
    sendStatus: (status: string, detail?: string) => void,
  ): Promise<void> {
    const startedAt = Date.now();
    const deadline = startedAt + WAIT_FOR_PAIRING_MODE_MS;
    let announced = false;
    let freshAdvertisementSeen = false;
    while (Date.now() < deadline) {
      try {
        const data = await connection.scanForDevice(PAIRING_MODE_SCAN_MS);
        if (data?.fresh) freshAdvertisementSeen = true;
        // Only trust the pairing flag of a fresh advertisement: a stored copy may still show an
        // old pairing mode (or miss a new one). If Homey returns no fresh advertisement at all for
        // a while, fall back to the stored ones rather than never pairing.
        const trustStored = !freshAdvertisementSeen && Date.now() - startedAt > TRUST_STORED_ADVERTISEMENTS_AFTER_MS;
        if (data?.pairingActive && (data.fresh || trustStored)) {
          this.log(`Pairing mode detected (${data.fresh ? 'fresh' : 'stored'} advertisement)`);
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
    }
    throw new Error('The W400 did not enter pairing mode within 90 seconds');
  }

};
