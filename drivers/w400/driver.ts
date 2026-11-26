import Homey from 'homey';
import { BonecoConnection, BleManagerLike } from '../../lib/connection';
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
  rssi?: number;
}

const WAIT_FOR_PAIRING_MODE_MS = 60_000;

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

    this.homey.flow.getActionCard('set_target_humidity')
      .registerRunListener(async (args) => deviceOf(args).applyChanges({ boneco_target_humidity: args.humidity }));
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
   * Shared by pairing and repair. The pair view (pair/pair_w400.html) calls:
   *   'discover'      -> list of W400s in range
   *   'start_pairing' -> waits for pairing mode, pairs, returns the device to create (or repairs)
   * and listens to 'pairing_status' for progress messages.
   */
  private registerPairHandlers(session: PairSessionLike, repairDevice?: BonecoW400Device): void {
    session.setHandler('get_mode', async () => (repairDevice ? 'repair' : 'pair'));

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
          rssi: advertisement.rssi,
        }));
    });

    session.setHandler('start_pairing', async (selected: DiscoveredDevice) => {
      const connection = new BonecoConnection(this.ble, selected.peripheralUuid, this.log.bind(this));

      await session.emit('pairing_status', 'waiting_for_pairing_mode');
      await this.waitForPairingMode(connection);

      await session.emit('pairing_status', 'connecting');
      const result = await connection.pair({
        onWaitingForButton: () => {
          session.emit('pairing_status', 'press_button').catch(this.error.bind(this));
        },
      });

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
    });
  }

  /** Re-scan until the W400 advertises pairing mode (power button held for 7 s). */
  private async waitForPairingMode(connection: BonecoConnection): Promise<void> {
    const deadline = Date.now() + WAIT_FOR_PAIRING_MODE_MS;
    while (Date.now() < deadline) {
      try {
        const { data } = await connection.findAdvertisement();
        if (data.isBonecoDevice && data.pairingActive) return;
      } catch (error) {
        this.log('Scan while waiting for pairing mode failed:', error instanceof Error ? error.message : error);
      }
      await new Promise((resolve) => this.homey.setTimeout(resolve, 2000));
    }
    throw new Error('The W400 did not enter pairing mode within 60 seconds');
  }

};
