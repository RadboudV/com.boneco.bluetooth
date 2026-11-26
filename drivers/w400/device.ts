import Homey from 'homey';
import {
  AuthRejectedError, BonecoConnection, BleManagerLike, ConnectedSession,
} from '../../lib/connection';
import {
  BluetoothModuleInfo, DeviceInfo, DeviceState, MODE_IDS, modeStatusFromId,
} from '../../lib/protocol';

/** Capability values the user (or a flow) can change. target_humidity is a fraction (0.30–0.70). */
export interface RequestedChanges {
  onoff?: boolean;
  target_humidity?: number;
  boneco_mode?: string;
  boneco_fan_level?: number;
  locked?: boolean;
}

const CAPABILITIES = [
  'onoff',
  'target_humidity',
  'boneco_humidity_setpoint',
  'measure_humidity',
  'measure_temperature',
  'boneco_mode',
  'boneco_fan_level',
  'locked',
  'boneco_alarm_no_water',
  'boneco_alarm_cleaning',
  'boneco_alarm_iss',
  'boneco_days_until_cleaning',
  'measure_signal_strength',
];

/** Capabilities of earlier versions that are removed on start-up. */
const OBSOLETE_CAPABILITIES = ['boneco_target_humidity'];

/** Consecutive failed polls (15 s apart) before the device is shown as unavailable: about 1 minute. */
const FAILURES_BEFORE_UNAVAILABLE = 5;
const RETRY_AFTER_FAILURE_MS = 15_000;
/** With "Stay connected" on: reconnect this soon after the W400 dropped the connection. */
const RECONNECT_AFTER_DROP_MS = 2_000;
/** Following the fan ramp-up after a change: read every second, at most this many times. */
const FAN_RAMP_READ_INTERVAL_MS = 1_000;
const FAN_RAMP_MAX_READS = 12;
/** The "Last error" setting holds the error plus recent connection events, cut to this length. */
const MAX_LAST_ERROR_LENGTH = 3_000;
/** Shortest poll interval in seconds; the connection-per-poll mode needs more time per poll. */
const MIN_POLL_INTERVAL_STAY_CONNECTED_S = 10;
const MIN_POLL_INTERVAL_S = 30;
/** Give the W400 a moment to apply a write before reading the state back. */
const SETTLE_AFTER_WRITE_MS = 500;
/**
 * Homey gives capability listeners and flow actions about 10 s. A change that takes longer
 * (scan + connect + login on a busy Bluetooth radio) continues in the background after this limit.
 */
const RESPONSE_LIMIT_MS = 7_000;

export default class BonecoW400Device extends Homey.Device {
  private connection!: BonecoConnection;
  private pollTimer?: NodeJS.Timeout;
  private consecutiveFailures = 0;
  /** Polls in a row in which the W400 refused the login (each already retried once). */
  private consecutiveLoginRefusals = 0;
  private stopped = false;
  private followingFanRamp = false;
  /** The Bluetooth module versions are read once after start-up (they only change with a firmware update). */
  private moduleInfoRead = false;

  async onInit(): Promise<void> {
    for (const capability of OBSOLETE_CAPABILITIES) {
      if (this.hasCapability(capability)) await this.removeCapability(capability);
    }
    for (const capability of CAPABILITIES) {
      if (!this.hasCapability(capability)) await this.addCapability(capability);
    }

    this.connection = this.createConnection();

    // Debounced like ha-boneco: several slider/toggle changes within a second become one write.
    this.registerMultipleCapabilityListener(
      ['onoff', 'target_humidity', 'boneco_mode', 'boneco_fan_level', 'locked'],
      async (changedValues) => this.applyChanges(changedValues as RequestedChanges),
      1000,
    );

    if (!this.getStoreValue('deviceKey')) {
      await this.setUnavailable(this.homey.__('errors.no_key'));
      return;
    }
    this.schedulePoll(1000);
  }

  async onUninit(): Promise<void> {
    await this.shutDown();
  }

  async onDeleted(): Promise<void> {
    await this.shutDown();
  }

  async onSettings({ newSettings, changedKeys }: {
    newSettings: { [key: string]: unknown };
    changedKeys: string[];
  }): Promise<void> {
    if (changedKeys.includes('stay_connected')) {
      this.connection.setStayConnected(newSettings.stay_connected === true);
      this.log(`Stay connected: ${newSettings.stay_connected === true ? 'on' : 'off'}`);
    }
    if (changedKeys.includes('poll_interval') || changedKeys.includes('stay_connected')) this.schedulePoll(1000);
  }

  private get stayConnected(): boolean {
    return this.getSetting('stay_connected') === true;
  }

  private createConnection(): BonecoConnection {
    const connection = new BonecoConnection(
      this.homey.ble as unknown as BleManagerLike,
      this.getData().id,
      this.log.bind(this),
    );
    connection.setStayConnected(this.stayConnected);
    connection.isDebugLogging = () => this.getSetting('debug_logging') === true;
    connection.onConnectionDropped = () => {
      // Only reconnect right away when the user wants a permanent connection.
      if (this.stayConnected && !this.stopped) this.schedulePoll(RECONNECT_AFTER_DROP_MS);
    };
    return connection;
  }

  /** Called by the driver after a successful repair. */
  async onRepaired(deviceKeyHex: string): Promise<void> {
    await this.setStoreValue('deviceKey', deviceKeyHex);
    this.consecutiveFailures = 0;
    await this.setAvailable();
    this.schedulePoll(1000);
  }

  /** Called by the driver when a repair failed: go back to normal polling with the old key. */
  async resumeAfterFailedRepair(): Promise<void> {
    this.schedulePoll(1000);
  }

  /** Called by the driver before pairing again, so the W400 is free for the pairing connection. */
  async releaseConnection(): Promise<void> {
    this.stopPolling();
    await this.connection.dispose().catch(this.error.bind(this));
    this.connection = this.createConnection();
  }

  // -------------------------------------------------------------------------
  // Public operations (capability listeners and flow actions)
  // -------------------------------------------------------------------------

  /** Apply user changes; answers within RESPONSE_LIMIT_MS, finishes in the background if needed. */
  async applyChanges(changes: RequestedChanges): Promise<void> {
    await this.respondWithinLimit('Change', this.writeChanges(changes));
  }

  async resetReminder(reminder: 'cleaning' | 'iss'): Promise<void> {
    await this.respondWithinLimit('Reminder reset', this.writeReminderReset(reminder));
  }

  /**
   * Wait for the operation up to RESPONSE_LIMIT_MS. Errors within that time are passed on (Homey shows
   * them); after it the operation continues, and a later failure is logged and corrected by a quick poll.
   */
  private async respondWithinLimit(description: string, operation: Promise<void>): Promise<void> {
    let finished = false;
    const tracked = operation.finally(() => {
      finished = true;
    });
    const limit = new Promise<void>((resolve) => this.homey.setTimeout(resolve, RESPONSE_LIMIT_MS));
    await Promise.race([tracked, limit]);
    if (!finished) {
      this.log(`${description} is taking longer than ${RESPONSE_LIMIT_MS} ms; continuing in the background`);
      tracked.catch((error) => {
        this.error(`${description} failed in the background:`, error instanceof Error ? error.message : error);
        this.schedulePoll(RETRY_AFTER_FAILURE_MS);
      });
    }
  }

  // -------------------------------------------------------------------------
  // Polling
  // -------------------------------------------------------------------------

  private async shutDown(): Promise<void> {
    this.stopPolling();
    await this.connection?.dispose().catch(this.error.bind(this));
  }

  private stopPolling(): void {
    this.stopped = true;
    if (this.pollTimer) this.homey.clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
  }

  private schedulePoll(delayMs?: number): void {
    if (this.pollTimer) this.homey.clearTimeout(this.pollTimer);
    this.stopped = false;
    const minimumSeconds = this.stayConnected ? MIN_POLL_INTERVAL_STAY_CONNECTED_S : MIN_POLL_INTERVAL_S;
    const intervalMs = Math.max(minimumSeconds, Number(this.getSetting('poll_interval')) || 60) * 1000;
    this.pollTimer = this.homey.setTimeout(() => this.poll(), delayMs ?? intervalMs);
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.connection.refreshSignalStrength();
      await this.withDevice(async () => undefined);
      this.schedulePoll();
    } catch {
      this.schedulePoll(this.consecutiveFailures < FAILURES_BEFORE_UNAVAILABLE ? RETRY_AFTER_FAILURE_MS : undefined);
    }
  }

  /**
   * Run the work on an authenticated connection, then read state + info and update capabilities.
   * Tracks failures and availability.
   */
  private async withDevice(work: (session: ConnectedSession) => Promise<void>): Promise<void> {
    try {
      await this.connection.run(this.getStoreValue('deviceKey'), async (session) => {
        await work(session);
        const rawState = await session.readRawState();
        const rawInfo = await session.readRawInfo();
        if (this.getSetting('debug_logging')) {
          this.log(`state=${rawState.toString('hex')} info=${rawInfo.toString('hex')}`);
        }
        await this.updateFromDevice(new DeviceState(rawState), await session.readInfo());
        await this.setValue('measure_signal_strength', await session.readSignalStrength());
        if (!this.moduleInfoRead) {
          await this.updateModuleInfoSettings(await session.readBluetoothModuleInfo());
          this.moduleInfoRead = true;
        }
      });
      this.consecutiveFailures = 0;
      this.consecutiveLoginRefusals = 0;
      if (!this.getAvailable()) await this.setAvailable();
    } catch (error) {
      this.consecutiveFailures++;
      this.consecutiveLoginRefusals = error instanceof AuthRejectedError ? this.consecutiveLoginRefusals + 1 : 0;
      const message = error instanceof Error ? error.message : String(error);
      this.error(`Bluetooth operation failed (${this.consecutiveFailures}x): ${message}`);
      await this.recordLastError(message);
      if (this.consecutiveFailures >= FAILURES_BEFORE_UNAVAILABLE) {
        // Only advise a repair when every recent attempt was a refused login.
        const unavailableMessage = this.consecutiveLoginRefusals >= FAILURES_BEFORE_UNAVAILABLE
          ? this.homey.__('errors.key_rejected')
          : message;
        await this.setUnavailable(unavailableMessage).catch(this.error.bind(this));
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Writing
  // -------------------------------------------------------------------------

  /** Read the current state, change it, write it back; withDevice then re-reads it. */
  private async writeChanges(changes: RequestedChanges): Promise<void> {
    await this.withDevice(async (session) => {
      const state = await session.readState();
      if (changes.onoff !== undefined) state.enabled = changes.onoff;
      if (changes.locked !== undefined) state.locked = changes.locked;
      if (changes.target_humidity !== undefined) state.setTargetHumidity(changes.target_humidity * 100);
      if (changes.boneco_mode !== undefined) state.modeStatus = modeStatusFromId(changes.boneco_mode);
      // Fan level last: the W400 (and pyboneco) switch to Normal mode when a fan level is set.
      if (changes.boneco_fan_level !== undefined) state.setFanLevel(changes.boneco_fan_level);
      await session.writeState(state);
      await this.settle();
    });
    // The W400 ramps the fan up step by step (about one level per second) after switching on or
    // changing the mode or fan level; follow it instead of waiting for the next poll.
    const fanMayRamp = changes.onoff === true || changes.boneco_mode !== undefined || changes.boneco_fan_level !== undefined;
    if (fanMayRamp) this.startFollowingFanRamp();
  }

  private startFollowingFanRamp(): void {
    if (this.followingFanRamp || this.stopped) return;
    this.followingFanRamp = true;
    this.followFanRamp()
      .catch((error) => this.log('Stopped following the fan ramp:', error instanceof Error ? error.message : error))
      .finally(() => {
        this.followingFanRamp = false;
      });
  }

  /** Read the state every second until the fan level has been the same for two reads in a row. */
  private async followFanRamp(): Promise<void> {
    let previousLevel = this.getCapabilityValue('boneco_fan_level');
    let unchangedReads = 0;
    for (let read = 1; read <= FAN_RAMP_MAX_READS && !this.stopped; read++) {
      await new Promise((resolve) => this.homey.setTimeout(resolve, FAN_RAMP_READ_INTERVAL_MS));
      await this.withDevice(async () => undefined);
      const level = this.getCapabilityValue('boneco_fan_level');
      unchangedReads = level === previousLevel ? unchangedReads + 1 : 0;
      if (unchangedReads >= 2) break;
      previousLevel = level;
    }
  }

  private async writeReminderReset(reminder: 'cleaning' | 'iss'): Promise<void> {
    await this.withDevice(async (session) => {
      const state = await session.readState();
      if (reminder === 'cleaning') state.resetCleanReminder();
      else state.resetIssReminder();
      await session.writeState(state);
      await this.settle();
    });
  }

  private settle(): Promise<void> {
    return new Promise((resolve) => this.homey.setTimeout(resolve, SETTLE_AFTER_WRITE_MS));
  }

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------

  private async updateFromDevice(state: DeviceState, info: DeviceInfo): Promise<void> {
    const previousNoWater = this.getCapabilityValue('boneco_alarm_no_water');
    const previousCleaning = this.getCapabilityValue('boneco_alarm_cleaning');
    const previousMode = this.getCapabilityValue('boneco_mode');

    const mode = MODE_IDS[state.modeStatus];
    const daysUntilCleaning = DeviceState.daysUntil(state.reminderCleanTimestamp);

    await this.setValue('onoff', state.enabled);
    await this.setValue('target_humidity', state.targetHumidity / 100);
    // Homey shows target_humidity as a fraction (0.6 %) outside the slider; this sensor shows 60 %.
    await this.setValue('boneco_humidity_setpoint', state.targetHumidity);
    await this.setValue('boneco_mode', mode);
    await this.setValue('boneco_fan_level', state.fanLevel >= 1 ? state.fanLevel : null);
    await this.setValue('locked', state.locked);
    await this.setValue('measure_humidity', info.humidity);
    await this.setValue('measure_temperature', info.temperature);
    await this.setValue('boneco_alarm_no_water', info.noWater);
    await this.setValue('boneco_alarm_cleaning', state.cleaningNeeded);
    await this.setValue('boneco_alarm_iss', state.changeIssNeeded);
    await this.setValue('boneco_days_until_cleaning', daysUntilCleaning);

    // Flow triggers on transitions only (not on the first read after start-up).
    // target_humidity_changed is Homey's own capability trigger.
    if (previousNoWater === false && info.noWater) {
      await this.trigger('water_tank_empty');
    } else if (previousNoWater === true && !info.noWater) {
      await this.trigger('water_tank_refilled');
    }
    if (previousCleaning === false && state.cleaningNeeded) await this.trigger('cleaning_needed');
    if (previousMode !== null && previousMode !== mode) await this.trigger('mode_changed', { mode });

    await this.updateInfoSettings(info);
  }

  /**
   * Show the error and the connection events leading up to it in the device settings,
   * so it can be read in the Homey app without the developer CLI.
   */
  private async recordLastError(message: string): Promise<void> {
    const when = new Date().toLocaleString('nl-NL', { timeZone: this.homey.clock.getTimezone() });
    const events = this.connection.recentEvents.join(' | ');
    const text = `${when}: ${message} ‖ ${events}`.slice(0, MAX_LAST_ERROR_LENGTH);
    await this.setSettings({ last_error: text }).catch(this.error.bind(this));
  }

  private async setValue(capability: string, value: unknown): Promise<void> {
    if (this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value).catch(this.error.bind(this));
  }

  private async trigger(cardId: string, tokens: Record<string, unknown> = {}): Promise<void> {
    await this.homey.flow.getDeviceTriggerCard(cardId).trigger(this, tokens).catch(this.error.bind(this));
  }

  private async updateInfoSettings(info: DeviceInfo): Promise<void> {
    await this.updateLabelSettings({
      firmware_version: info.softwareVersion,
      hardware_version: info.hardwareVersion,
      serial_number: String(info.serialNumber),
      bluetooth_address: this.getStoreValue('address') || '-',
    });
  }

  private async updateModuleInfoSettings(moduleInfo: BluetoothModuleInfo): Promise<void> {
    this.log('Bluetooth module info:', JSON.stringify(moduleInfo));
    await this.updateLabelSettings({
      ble_model_number: [moduleInfo.manufacturerName, moduleInfo.modelNumber].filter(Boolean).join(' ') || '-',
    });
  }

  /** Write label settings, only the ones that changed. */
  private async updateLabelSettings(wanted: Record<string, string>): Promise<void> {
    const changed: Record<string, string> = {};
    for (const [key, value] of Object.entries(wanted)) {
      if (this.getSetting(key) !== value) changed[key] = value;
    }
    if (Object.keys(changed).length > 0) await this.setSettings(changed).catch(this.error.bind(this));
  }
}

module.exports = BonecoW400Device;
