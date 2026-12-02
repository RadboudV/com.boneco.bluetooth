/*
 * Shared Homey device for all BONECO Bluetooth drivers (W400, H300 / H320 / H400, H700, fans).
 * Each driver's device.ts only says which device family it is.
 */

import Homey from 'homey';
import {
  AuthRejectedError, BonecoConnection, BleManagerLike, ConnectedSession,
} from './connection';
import {
  BluetoothModuleInfo, DeviceInfo, DeviceState, MODE_IDS, OPERATING_MODE_IDS, OperationMode, ReminderKind,
  modeStatusFromId, operatingModeFromId,
} from './protocol';
import {
  DeviceFamily, modelForDeviceType, modelNumberForDeviceType, productIdsForDeviceType,
} from './models';
import { KNOWN_KEYS_SETTING } from './known-keys';
import { WIDGET_CAPABILITIES, WidgetState, widgetStateFrom } from './widget-state';

/** Realtime event telling the humidifier widget that a device's values changed (data: { id }). */
export const WIDGET_STATE_EVENT = 'humidifier-state';

/** Capability values the user (or a flow) can change. target_humidity is a fraction (0.30–0.70). */
export interface RequestedChanges {
  onoff?: boolean;
  target_humidity?: number;
  boneco_operating_mode?: string;
  boneco_mode?: string;
  boneco_fan_level?: number;
  locked?: boolean;
}

const SETABLE_CAPABILITIES = ['onoff', 'target_humidity', 'boneco_operating_mode', 'boneco_mode', 'boneco_fan_level', 'locked'];

const HUMIDIFIER_CAPABILITIES = [
  'onoff',
  'boneco_fan_level',
  'target_humidity',
  'boneco_humidity_setpoint',
  'measure_humidity',
  'measure_temperature',
  'boneco_mode',
  'locked',
  'boneco_alarm_no_water',
  'boneco_alarm_cleaning',
  'boneco_alarm_iss',
  'boneco_alarm_fan',
  'boneco_days_until_cleaning',
  'measure_power',
];

const SIMPLE_CLIMATE_CAPABILITIES = [
  'onoff',
  'boneco_fan_level',
  'target_humidity',
  'boneco_humidity_setpoint',
  'measure_humidity',
  'measure_temperature',
  'boneco_operating_mode',
  'boneco_mode',
  'locked',
  'boneco_alarm_no_water',
  'boneco_alarm_filter',
  'boneco_alarm_cleaning',
  'boneco_alarm_iss',
  'boneco_alarm_fan',
  'boneco_days_until_cleaning',
  'boneco_days_until_filter',
];

// Fan level and target humidity come first (the sliders), then the sensors; air quality and VOC
// sit with the readings. Keep this in step with each driver's driver.compose.json capabilities.
const TOP_CLIMATE_CAPABILITIES = [
  'onoff',
  'boneco_fan_level',
  'target_humidity',
  'boneco_humidity_setpoint',
  'measure_humidity',
  'measure_temperature',
  'boneco_air_quality',
  'boneco_voc',
  'boneco_operating_mode',
  'boneco_mode',
  'locked',
  'boneco_alarm_no_water',
  'boneco_alarm_filter',
  'boneco_alarm_change_water',
  'boneco_alarm_front_cover',
  'boneco_alarm_cleaning',
  'boneco_alarm_iss',
  'boneco_alarm_fan',
  'boneco_days_until_cleaning',
  'boneco_days_until_filter',
  'measure_power',
];

/** Fans: measure_temperature is added once the fan reports a temperature. */
const AIR_FAN_CAPABILITIES = [
  'onoff',
  'boneco_fan_level',
  'locked',
  'boneco_alarm_fan',
];

export const CAPABILITIES_BY_FAMILY: Record<DeviceFamily, string[]> = {
  [DeviceFamily.Humidifier]: HUMIDIFIER_CAPABILITIES,
  [DeviceFamily.SimpleClimate]: SIMPLE_CLIMATE_CAPABILITIES,
  [DeviceFamily.TopClimate]: TOP_CLIMATE_CAPABILITIES,
  [DeviceFamily.AirFan]: AIR_FAN_CAPABILITIES,
};

/**
 * Approximate power use in watts, per model (product id): index 0 = standby (off), index 1-6 = fan level.
 * - W400: all values from the type label (24 V DC).
 * - H700: the manual gives standby < 0.5 W, level 1 2.6 W and level 6 26.5 W.
 * - H320: the manual gives standby 0.5 W, level 1 5.0 W and level 6 11.0 W.
 * - H300: the manual gives standby 0.04 W, level 1 4.2 W and level 6 11.6 W.
 * - H400: the manual gives only 4.2-11.6 W, the H300's figures; its standby is taken from the H300.
 * Levels 2-5 of the H700, H320, H300 and H400 are estimated with a constant factor per level (H700 x1.59,
 * H320 x1.17, H300/H400 x1.23): the curve that, fitted to the W400's levels 1 and 6, matches its measured
 * label within about 0.2 W. The H700's standby uses the 0.5 W upper bound. Models not listed (H500, H600)
 * get no measure_power.
 */
const POWER_BY_MODEL: Record<string, number[]> = {
  W400: [0.6, 2.7, 3.4, 4.6, 6.2, 8.6, 11.5],
  H700: [0.5, 2.6, 4.1, 6.6, 10.5, 16.7, 26.5],
  H320: [0.5, 5.0, 5.9, 6.9, 8.0, 9.4, 11.0],
  H300: [0.04, 4.2, 5.1, 6.3, 7.7, 9.5, 11.6],
  H400: [0.04, 4.2, 5.1, 6.3, 7.7, 9.5, 11.6],
};

/** Model assumed for the power table before the device has reported its type (one-model drivers only). */
const POWER_MODEL_BY_FAMILY: Partial<Record<DeviceFamily, string>> = {
  [DeviceFamily.Humidifier]: 'W400',
  [DeviceFamily.TopClimate]: 'H700',
};

/** Name used in messages when the exact model is not known yet. */
const DEFAULT_LABEL_BY_FAMILY: Record<DeviceFamily, string> = {
  [DeviceFamily.Humidifier]: 'W400',
  [DeviceFamily.SimpleClimate]: 'BONECO device',
  [DeviceFamily.TopClimate]: 'H700',
  [DeviceFamily.AirFan]: 'BONECO fan',
};

/** Capabilities of earlier versions that are removed on start-up. */
/** Removed from the app: dropped from existing devices on start. measure_signal_strength: Homey gives no usable RSSI. */
const OBSOLETE_CAPABILITIES = ['boneco_target_humidity', 'measure_signal_strength'];

/** Consecutive failed polls (15 s apart) before the device is shown as unavailable: about 1 minute. */
const FAILURES_BEFORE_UNAVAILABLE = 5;
const RETRY_AFTER_FAILURE_MS = 15_000;
/** With "Stay connected" on: reconnect this soon after the device dropped the connection. */
const RECONNECT_AFTER_DROP_MS = 2_000;
/** Following the fan ramp-up after a change: read every second, at most this many times. */
const FAN_RAMP_READ_INTERVAL_MS = 1_000;
const FAN_RAMP_MAX_READS = 12;
/** The "Last error" setting holds the error plus recent connection events, cut to this length. */
const MAX_LAST_ERROR_LENGTH = 3_000;
/** Shortest poll interval in seconds; the connection-per-poll mode needs more time per poll. */
const MIN_POLL_INTERVAL_STAY_CONNECTED_S = 10;
const MIN_POLL_INTERVAL_S = 30;
/** Give the device a moment to apply a write before reading the state back. */
const SETTLE_AFTER_WRITE_MS = 500;
/**
 * Homey gives capability listeners, flow actions and settings about 10 s. A change that takes longer
 * (scan + connect + login on a busy Bluetooth radio) continues in the background after this limit.
 */
const RESPONSE_LIMIT_MS = 7_000;

export default class BonecoDevice extends Homey.Device {
  private connection!: BonecoConnection;
  private pollTimer?: NodeJS.Timeout;
  private consecutiveFailures = 0;
  /** Polls in a row in which the device refused the login (each already retried once). */
  private consecutiveLoginRefusals = 0;
  /** Device deleted or app stopping: nothing may poll, reconnect or write capabilities any more. */
  private removed = false;
  /** Polling paused while a repair uses the Bluetooth connection. */
  private pollingPaused = false;
  private followingFanRamp = false;
  /** The Bluetooth module versions are read once after start-up (they only change with a firmware update). */
  private moduleInfoRead = false;
  /** While the user's new LED brightness settings are being saved, they are not overwritten from the device. */
  private savingLedSettings = false;
  /**
   * Target humidity the user last set, as a percentage, kept until the device reports it back. The W400
   * ignores a target-humidity change while it is off and reverts to its stored value, so the value is
   * re-applied on every write (for example when the device is switched on) and shown meanwhile.
   */
  private pendingTargetHumidity?: number;

  /** Pending realtime notification for the dashboard widget (several values change per poll). */
  private widgetNotifyTimer?: NodeJS.Timeout;

  /** Protocol variant; overridden by each driver's device class. */
  get family(): DeviceFamily {
    return DeviceFamily.Humidifier;
  }

  /** Model number for messages and the device name, from the device type stored at pairing. */
  get modelLabel(): string {
    const deviceType = this.getStoreValue('deviceType');
    return (typeof deviceType === 'number' && modelNumberForDeviceType(deviceType))
      || DEFAULT_LABEL_BY_FAMILY[this.family];
  }

  async onInit(): Promise<void> {
    for (const capability of OBSOLETE_CAPABILITIES) {
      if (this.hasCapability(capability)) await this.removeCapability(capability);
    }
    for (const capability of CAPABILITIES_BY_FAMILY[this.family]) {
      if (!this.hasCapability(capability)) await this.addCapability(capability);
    }

    this.connection = this.createConnection();

    // Debounced like ha-boneco: several slider/toggle changes within a second become one write.
    this.registerMultipleCapabilityListener(
      SETABLE_CAPABILITIES.filter((capability) => this.hasCapability(capability)),
      async (changedValues) => {
        await this.applyChanges(changedValues as RequestedChanges);
        // Homey stores these values itself once this listener resolves; the debounce lets that land first.
        this.notifyWidget();
      },
      1000,
    );

    if (!this.getStoreValue('deviceKey')) {
      await this.setUnavailable(this.homey.__('errors.no_key'));
      return;
    }
    this.rememberKeyForReAdding();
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
    if (changedKeys.includes('min_led_brightness') || changedKeys.includes('max_led_brightness')) {
      const minimum = Number(newSettings.min_led_brightness);
      const maximum = Number(newSettings.max_led_brightness);
      if (minimum > maximum) throw new Error(this.homey.__('errors.led_brightness_order'));
      this.savingLedSettings = true;
      try {
        await this.respondWithinLimit('LED brightness change', this.writeLedBrightness(minimum, maximum)
          .finally(() => {
            this.savingLedSettings = false;
          }));
      } catch (error) {
        this.savingLedSettings = false;
        throw error;
      }
    }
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
    connection.deviceFamily = this.family;
    connection.deviceLabel = this.modelLabel;
    connection.setStayConnected(this.stayConnected);
    connection.isDebugLogging = () => this.getSetting('debug_logging') === true;
    connection.onConnectionDropped = () => {
      // Only reconnect right away when the user wants a permanent connection.
      if (this.stayConnected && !this.stopped) this.schedulePoll(RECONNECT_AFTER_DROP_MS);
    };
    return connection;
  }

  /**
   * Keep this device's key in the app settings, so it can be added again without pairing mode after it
   * was deleted (the device gives the same key at every pairing).
   */
  private rememberKeyForReAdding(): void {
    const keys = (this.homey.settings.get(KNOWN_KEYS_SETTING) ?? {}) as Record<string, string>;
    const deviceKey = this.getStoreValue('deviceKey');
    if (typeof deviceKey !== 'string' || keys[this.getData().id] === deviceKey) return;
    keys[this.getData().id] = deviceKey;
    this.homey.settings.set(KNOWN_KEYS_SETTING, keys);
  }

  /** Called by the driver after a successful repair. */
  async onRepaired(deviceKeyHex: string): Promise<void> {
    await this.setStoreValue('deviceKey', deviceKeyHex);
    this.consecutiveFailures = 0;
    await this.setAvailable();
    this.resumePolling(1000);
  }

  /** Called by the driver when a repair failed: go back to normal polling with the old key. */
  async resumeAfterFailedRepair(): Promise<void> {
    this.resumePolling(1000);
  }

  /** Called by the driver before pairing again, so the device is free for the pairing connection. */
  async releaseConnection(): Promise<void> {
    this.pollingPaused = true;
    this.clearPollTimer();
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

  async resetReminder(reminder: ReminderKind): Promise<void> {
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

  /** True when the device was deleted or polling is paused for a repair. */
  private get stopped(): boolean {
    return this.removed || this.pollingPaused;
  }

  private async shutDown(): Promise<void> {
    this.removed = true;
    this.clearPollTimer();
    if (this.widgetNotifyTimer) this.homey.clearTimeout(this.widgetNotifyTimer);
    await this.connection?.dispose().catch(this.error.bind(this));
  }

  private clearPollTimer(): void {
    if (this.pollTimer) this.homey.clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
  }

  /** Continue polling after a repair (successful or not). */
  private resumePolling(delayMs?: number): void {
    this.pollingPaused = false;
    this.schedulePoll(delayMs);
  }

  /**
   * Plan the next poll. Does nothing once the device is deleted or while a repair runs: before 1.1.6
   * a poll that was running when the device was deleted planned the next one again, so a deleted
   * device kept the W400 connected (and invisible for pairing) until the app restarted.
   */
  private schedulePoll(delayMs?: number): void {
    this.clearPollTimer();
    if (this.stopped) return;
    const minimumSeconds = this.stayConnected ? MIN_POLL_INTERVAL_STAY_CONNECTED_S : MIN_POLL_INTERVAL_S;
    const intervalMs = Math.max(minimumSeconds, Number(this.getSetting('poll_interval')) || 60) * 1000;
    this.pollTimer = this.homey.setTimeout(() => this.poll(), delayMs ?? intervalMs);
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    try {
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
    if (this.removed) throw new Error('The device was deleted');
    try {
      await this.connection.run(this.getStoreValue('deviceKey'), async (session) => {
        await work(session);
        const rawState = await session.readRawState();
        const rawInfo = await session.readRawInfo();
        if (this.getSetting('debug_logging')) {
          this.log(`state=${rawState.toString('hex')} info=${rawInfo.toString('hex')}`);
        }
        await this.updateFromDevice(new DeviceState(rawState, this.family), await session.readInfo());
        if (!this.moduleInfoRead) {
          await this.updateModuleInfoSettings(await session.readBluetoothModuleInfo());
          this.moduleInfoRead = true;
        }
      });
      this.consecutiveFailures = 0;
      this.consecutiveLoginRefusals = 0;
      if (!this.getAvailable()) await this.setAvailable();
    } catch (error) {
      if (this.removed) throw error;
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
    if (changes.target_humidity !== undefined) {
      this.pendingTargetHumidity = Math.round(changes.target_humidity * 100);
    }
    await this.withDevice(async (session) => {
      const state = await session.readState();
      if (changes.onoff !== undefined) state.enabled = changes.onoff;
      if (changes.locked !== undefined) state.locked = changes.locked;
      // Re-apply the user's target humidity on every write, so switching the device on carries it over.
      if (this.pendingTargetHumidity !== undefined) state.setTargetHumidity(this.pendingTargetHumidity);
      // Operating mode before mode: it decides which modes are available (purifier: Normal only).
      if (changes.boneco_operating_mode !== undefined) {
        state.setOperatingMode(operatingModeFromId(changes.boneco_operating_mode));
      }
      if (changes.boneco_mode !== undefined) state.setModeStatus(modeStatusFromId(changes.boneco_mode));
      // Fan level last: the device (and pyboneco) switch to Normal mode when a fan level is set.
      if (changes.boneco_fan_level !== undefined) state.setFanLevel(changes.boneco_fan_level);
      await session.writeState(state);
      await this.settle();
    });
    // The device ramps the fan up step by step (about one level per second) after switching on or
    // changing the mode or fan level; follow it instead of waiting for the next poll.
    const fanMayRamp = changes.onoff === true || changes.boneco_mode !== undefined
      || changes.boneco_fan_level !== undefined || changes.boneco_operating_mode !== undefined;
    if (fanMayRamp) this.startFollowingFanRamp();
  }

  private async writeLedBrightness(minimum: number, maximum: number): Promise<void> {
    await this.withDevice(async (session) => {
      const state = await session.readState();
      state.setLedBrightness(minimum, maximum);
      await session.writeState(state);
      await this.settle();
    });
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

  private async writeReminderReset(reminder: ReminderKind): Promise<void> {
    await this.withDevice(async (session) => {
      const state = await session.readState();
      state.resetReminder(reminder);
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
    const previousFilter = this.getCapabilityValue('boneco_alarm_filter');
    const previousMode = this.getCapabilityValue('boneco_mode');
    const previousOperatingMode = this.getCapabilityValue('boneco_operating_mode');

    await this.setValue('onoff', state.enabled);
    await this.setValue('locked', state.locked);
    await this.setValue('boneco_fan_level', state.fanLevel >= 1 ? state.fanLevel : null);
    await this.setValue('boneco_alarm_fan', info.fanError);
    const power = this.approximatePower(state);
    // Drivers with several models (H300 / H320 / H400) get the capability only once the model is known to have a table.
    if (power !== null && !this.hasCapability('measure_power')) {
      await this.addCapability('measure_power').catch(this.error.bind(this));
    }
    await this.setValue('measure_power', power);

    if (state.isAirFan) {
      // Fans: the temperature capability is only added when the fan reports one.
      if (info.temperature !== null && !this.hasCapability('measure_temperature')) {
        await this.addCapability('measure_temperature').catch(this.error.bind(this));
      }
      await this.setValue('measure_temperature', state.enabled ? info.temperature : null);
      await this.updateDeviceSettings(state, info);
      return;
    }

    // The W400 stops measuring while it is off and then reports a stale, invalid reading (seen as a
    // static 25 °C / 45 %), so temperature and humidity are shown as unknown while the device is off.
    const measuredHumidity = state.enabled ? info.humidity : null;
    const measuredTemperature = state.enabled ? info.temperature : null;

    // Show the pending target humidity until the device has adopted it; clear it once it matches.
    if (this.pendingTargetHumidity !== undefined && state.targetHumidity === this.pendingTargetHumidity) {
      this.pendingTargetHumidity = undefined;
    }
    const shownTargetHumidity = this.pendingTargetHumidity ?? state.targetHumidity;

    const mode = MODE_IDS[state.modeStatus];
    const operatingMode = state.operatingMode === OperationMode.None ? null : OPERATING_MODE_IDS[state.operatingMode];

    await this.setValue('target_humidity', shownTargetHumidity / 100);
    // Homey shows target_humidity as a fraction (0.6 %) outside the slider; this sensor shows 60 %.
    await this.setValue('boneco_humidity_setpoint', shownTargetHumidity);
    await this.setValue('boneco_mode', mode);
    await this.setValue('boneco_operating_mode', operatingMode);
    await this.setValue('measure_humidity', measuredHumidity);
    await this.setValue('measure_temperature', measuredTemperature);
    await this.setValue('boneco_alarm_no_water', info.noWater);
    await this.setValue('boneco_alarm_cleaning', state.cleaningNeeded);
    await this.setValue('boneco_alarm_iss', state.changeIssNeeded);
    await this.setValue('boneco_alarm_filter', state.changeFilterNeeded);
    await this.setValue('boneco_alarm_change_water', state.changeWaterNeeded);
    await this.setValue('boneco_alarm_front_cover', info.frontCoverError);
    await this.setValue('boneco_air_quality', info.particleLevel);
    await this.setValue('boneco_voc', info.voc);
    await this.setValue('boneco_days_until_cleaning', state.daysUntilReminder('cleaning'));
    await this.setValue('boneco_days_until_filter', state.daysUntilReminder('filter'));

    // Flow triggers on transitions only (not on the first read after start-up).
    // target_humidity_changed is Homey's own capability trigger.
    if (previousNoWater === false && info.noWater) {
      await this.trigger('water_tank_empty');
    } else if (previousNoWater === true && !info.noWater) {
      await this.trigger('water_tank_refilled');
    }
    if (previousCleaning === false && state.cleaningNeeded) await this.trigger('cleaning_needed');
    if (previousFilter === false && state.changeFilterNeeded) await this.trigger('filter_needed');
    if (previousMode !== null && previousMode !== mode) await this.trigger('mode_changed', { mode });
    if (operatingMode !== null && previousOperatingMode !== null && previousOperatingMode !== operatingMode) {
      await this.trigger('operating_mode_changed', { operating_mode: operatingMode });
    }

    await this.updateDeviceSettings(state, info);
  }

  /**
   * Power from the manual or type label: standby when off, otherwise the value for the current fan level
   * (level 1 while the device has not reported a level yet). Null when the model has no table.
   */
  /**
   * Model whose power table applies. A device type shared by two models (type 3: H400 and H500) needs the
   * model from the advertised name, stored at pairing; without it there is no table, rather than the H400's
   * values for an H500. Before the device has reported its type, one-model drivers use their own model.
   */
  private powerModel(): string | undefined {
    const deviceType = this.getStoreValue('deviceType');
    if (typeof deviceType !== 'number') return POWER_MODEL_BY_FAMILY[this.family];
    const productIds = productIdsForDeviceType(deviceType);
    if (productIds.length === 1) return productIds[0];
    const advertised = this.getStoreValue('advertisedModel');
    return typeof advertised === 'string' && productIds.includes(advertised) ? advertised : undefined;
  }

  private approximatePower(state: DeviceState): number | null {
    const productId = this.powerModel();
    const table = productId ? POWER_BY_MODEL[productId] : undefined;
    if (!table) return null;
    if (!state.enabled) return table[0];
    const level = Math.max(1, Math.min(state.fanLevel, table.length - 1));
    return table[level];
  }

  /**
   * Show the error and the connection events leading up to it in the device settings,
   * so it can be read in the Homey app without the developer CLI.
   */
  private async recordLastError(message: string): Promise<void> {
    if (this.removed) return;
    const when = new Date().toLocaleString('nl-NL', { timeZone: this.homey.clock.getTimezone() });
    const events = this.connection.recentEvents.join(' | ');
    const text = `${when}: ${message} ‖ ${events}`.slice(0, MAX_LAST_ERROR_LENGTH);
    await this.setSettings({ last_error: text }).catch(this.error.bind(this));
  }

  /** Set a capability value when the device has the capability and the value changed. */
  private async setValue(capability: string, value: unknown): Promise<void> {
    if (this.removed || !this.hasCapability(capability) || this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value).catch(this.error.bind(this));
    if ((WIDGET_CAPABILITIES as readonly string[]).includes(capability)) this.notifyWidget();
  }

  /** What the humidifier dashboard widget shows for this device. */
  widgetState(): WidgetState {
    const value = <T>(capability: string): T | null => (
      this.hasCapability(capability) ? (this.getCapabilityValue(capability) as T | null) ?? null : null);
    return widgetStateFrom({
      onoff: value<boolean>('onoff'),
      boneco_fan_level: value<number>('boneco_fan_level'),
      target_humidity: value<number>('target_humidity'),
      measure_humidity: value<number>('measure_humidity'),
      boneco_mode: value<string>('boneco_mode'),
      boneco_operating_mode: value<string>('boneco_operating_mode'),
    });
  }

  /**
   * Tell the dashboard widget this device changed, at most once per 300 ms: a poll updates several values
   * in a row. The widget then fetches the new state; it also refreshes on its own as a fallback.
   */
  private notifyWidget(): void {
    if (this.widgetNotifyTimer || this.removed) return;
    this.widgetNotifyTimer = this.homey.setTimeout(() => {
      this.widgetNotifyTimer = undefined;
      // Read through a cast: realtime() is in the SDK but not necessarily in the app's type package.
      const api = this.homey.api as unknown as { realtime(event: string, data: unknown): unknown };
      Promise.resolve(api.realtime(WIDGET_STATE_EVENT, { id: this.getData().id }))
        .catch((error: unknown) => this.error('Widget update failed:', error instanceof Error ? error.message : error));
    }, 300);
  }

  private async trigger(cardId: string, tokens: Record<string, unknown> = {}): Promise<void> {
    await this.homey.flow.getDeviceTriggerCard(cardId).trigger(this, tokens).catch(this.error.bind(this));
  }

  /** Information labels, the model, and the LED brightness the device currently uses. */
  private async updateDeviceSettings(state: DeviceState, info: DeviceInfo): Promise<void> {
    if (this.getStoreValue('deviceType') !== info.deviceType) {
      // Devices paired with app versions before 1.1.0 have no device type stored yet.
      await this.setStoreValue('deviceType', info.deviceType).catch(this.error.bind(this));
      this.connection.deviceLabel = this.modelLabel;
    }
    const model = modelForDeviceType(info.deviceType);
    const wanted: Record<string, string | number> = {
      model: modelNumberForDeviceType(info.deviceType) ?? '?',
      firmware_version: info.softwareVersion,
      hardware_version: info.hardwareVersion,
      serial_number: String(info.serialNumber),
      bluetooth_address: this.getStoreValue('address') || '-',
    };
    if (!this.savingLedSettings) {
      wanted.min_led_brightness = state.minLedBrightness;
      wanted.max_led_brightness = state.maxLedBrightness;
    }
    await this.updateChangedSettings(wanted);
    if (model && model.family !== this.family && !this.getStoreValue('familyWarningLogged')) {
      this.error(`Device type ${info.deviceType} (${model.productId}) belongs to a different driver (${model.family})`);
      await this.setStoreValue('familyWarningLogged', true).catch(this.error.bind(this));
    }
  }

  private async updateModuleInfoSettings(moduleInfo: BluetoothModuleInfo): Promise<void> {
    this.log('Bluetooth module info:', JSON.stringify(moduleInfo));
    await this.updateChangedSettings({
      ble_model_number: [moduleInfo.manufacturerName, moduleInfo.modelNumber].filter(Boolean).join(' ') || '-',
    });
  }

  /** Write settings, only the ones that changed. */
  private async updateChangedSettings(wanted: Record<string, string | number>): Promise<void> {
    if (this.removed) return;
    const changed: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(wanted)) {
      if (this.getSetting(key) !== value) changed[key] = value;
    }
    if (Object.keys(changed).length > 0) await this.setSettings(changed).catch(this.error.bind(this));
  }
}
