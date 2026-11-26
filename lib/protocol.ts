/*
 * BONECO Bluetooth protocol (W400, non-SMART edition).
 *
 * Ported from pyboneco by DeKaN (MIT licence):
 * https://github.com/DeKaN/pyboneco
 *
 * This file has no Homey dependencies, so it can be unit tested with plain Node.
 */

import crypto from 'crypto';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const BONECO_MANUFACTURER_ID = 0x0299;
export const BONECO_DATA_MARKER = 66;

export const MIN_TARGET_HUMIDITY = 30;
export const MAX_TARGET_HUMIDITY = 70;
export const MIN_FAN_LEVEL = 1;
export const MAX_FAN_LEVEL = 6;

/** Days until the next cleaning / ISS replacement after a reminder reset (same as ha-boneco). */
export const CLEAN_PERIOD_DAYS = 14;
export const ISS_REPLACE_PERIOD_DAYS = 365;

export const UUIDS = {
  serviceDeviceState: 'fdce1234-1013-4120-b919-1dbb32a2d132',
  characteristicDeviceState: 'fdce2345-1013-4120-b919-1dbb32a2d132',
  characteristicDeviceInfo: 'fdce2346-1013-4120-b919-1dbb32a2d132',
  characteristicDeviceName: 'fdce2349-1013-4120-b919-1dbb32a2d132',
  serviceAppAuth: 'fdce1236-1013-4120-b919-1dbb32a2d132',
  characteristicAuth: 'fdce2347-1013-4120-b919-1dbb32a2d132',
  characteristicAuthAndService: 'fdce2348-1013-4120-b919-1dbb32a2d132',
} as const;

/** Standard Bluetooth Device Information Service (0x180A) characteristics, read from the BLE module. */
export const DEVICE_INFORMATION_CHARACTERISTICS = {
  manufacturerName: '2a29',
  modelNumber: '2a24',
  hardwareRevision: '2a27',
  firmwareRevision: '2a26',
  softwareRevision: '2a28',
} as const;

export type BluetoothModuleInfo = Partial<Record<keyof typeof DEVICE_INFORMATION_CHARACTERISTICS, string>>;

const BLUETOOTH_BASE_UUID_SUFFIX = '00001000800000805f9b34fb';

/**
 * Homey reports UUIDs lowercase without dashes; compare in that form.
 * Standard 16-bit UUIDs (0000xxxx-0000-1000-8000-00805f9b34fb) are shortened to their 4 hex digits.
 */
export function normalizeUuid(uuid: string): string {
  const compact = uuid.replace(/-/g, '').toLowerCase();
  if (compact.length === 32 && compact.startsWith('0000') && compact.endsWith(BLUETOOTH_BASE_UUID_SUFFIX)) {
    return compact.slice(4, 8);
  }
  return compact;
}

/** Text characteristic (Device Information Service): UTF-8 without trailing zero bytes. */
export function parseTextCharacteristic(data: Buffer): string {
  return data.toString('utf8').replace(/\0+$/g, '').trim();
}

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export enum AuthState {
  /** Connected, nonce not received yet. */
  WaitingForNonce = -2,
  AuthError = -1,
  GotNonce = 0,
  ConfirmWaiting = 1,
  Confirmed = 2,
  GotDeviceKey = 3,
  AuthSuccess = 9,
}

export enum OperationMode {
  None = 0,
  Humidifier = 1,
  Purifier = 2,
  Hybrid = 3,
}

export enum ModeStatus {
  Custom = 0,
  Auto = 1,
  Baby = 2,
  Sleep = 3,
}

export enum TimerStatus {
  Off = 0,
  ActiveOff = 1,
  ActiveOn = 2,
  Reserved = 3,
}

/** Homey enum ids for the mode capability, indexed by ModeStatus. */
export const MODE_IDS: Record<ModeStatus, string> = {
  [ModeStatus.Custom]: 'normal',
  [ModeStatus.Auto]: 'auto',
  [ModeStatus.Baby]: 'baby',
  [ModeStatus.Sleep]: 'sleep',
};

export function modeStatusFromId(modeId: string): ModeStatus {
  const entry = Object.entries(MODE_IDS).find(([, id]) => id === modeId);
  if (!entry) throw new Error(`Unknown mode: ${modeId}`);
  return Number(entry[0]) as ModeStatus;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** pyboneco build_software_version: "major.minor<patch1><patch2>" from two nibble-packed bytes. */
export function buildSoftwareVersion(highByte: number, lowByte: number): string {
  const major = (highByte >> 4) & 0xF;
  const minor = highByte & 0xF;
  const patchHigh = (lowByte >> 4) & 0xF;
  const patchLow = lowByte & 0xF;
  return `${major}.${minor}${patchHigh}${patchLow}`;
}

function readUnsignedLittleEndian(buffer: Buffer, offset: number, byteCount: number): number {
  let value = 0;
  for (let index = byteCount - 1; index >= 0; index--) {
    value = value * 256 + buffer[offset + index];
  }
  return value;
}

// ---------------------------------------------------------------------------
// Advertisement
// ---------------------------------------------------------------------------

export interface AdvertisementData {
  isBonecoDevice: boolean;
  pairingActive: boolean;
  serviceMode: boolean;
  softwareVersion?: string;
}

/**
 * Parse BONECO manufacturer data.
 * Homey (like noble) usually includes the 2-byte little-endian company id at the start;
 * bleak strips it. Both forms are accepted.
 */
export function parseAdvertisement(manufacturerData: Buffer | undefined | null): AdvertisementData {
  const notBoneco: AdvertisementData = { isBonecoDevice: false, pairingActive: false, serviceMode: false };
  if (!manufacturerData || manufacturerData.length < 9) return notBoneco;

  let payload = manufacturerData;
  const hasCompanyIdPrefix = manufacturerData.length >= 11
    && manufacturerData.readUInt16LE(0) === BONECO_MANUFACTURER_ID
    && manufacturerData[2] === BONECO_DATA_MARKER;
  if (hasCompanyIdPrefix) {
    payload = manufacturerData.subarray(2);
  } else if (manufacturerData[0] !== BONECO_DATA_MARKER) {
    return notBoneco;
  }

  const flags = payload[8];
  return {
    isBonecoDevice: true,
    softwareVersion: buildSoftwareVersion(payload[3], payload[2]),
    pairingActive: (flags & 0x01) === 1,
    serviceMode: ((flags >> 1) & 0x01) === 1,
  };
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

const AUTH_LEVEL_KEYS: Record<number, Buffer> = {
  0: Buffer.from('00000102010201020102010201020102', 'hex'),
  1: Buffer.from('00000102010201020102010201020102', 'hex'),
  2: Buffer.from('02020102010201020102010201020102', 'hex'),
  3: Buffer.from('03030102010201020102010201020102', 'hex'),
  4: Buffer.from('00040102010201020102010201020102', 'hex'),
};

/**
 * Auth state machine. Feed it the notifications of the two auth characteristics;
 * it tells the connection what to write next.
 *
 * Normal connect (key known):   nonce -> GotDeviceKey -> write level 1 -> AuthSuccess
 * First pairing (no key):       nonce -> GotNonce -> write level 0 -> ConfirmWaiting
 *                               -> user presses power button -> Confirmed
 *                               -> write key request -> GotDeviceKey -> write level 1 -> AuthSuccess
 */
export class AuthSession {
  private nonce: Buffer = Buffer.alloc(0);
  private deviceKey: Buffer;
  private currentState: AuthState = AuthState.WaitingForNonce;
  private currentAuthLevel = -1;
  /** Number of different nonces received in this login; more than one means the W400 restarted the login. */
  nonceCount = 0;
  /** Number of times an already received nonce was delivered again. */
  duplicateNonceCount = 0;
  private stateListener?: (state: AuthState) => void;

  constructor(deviceKeyHex = '') {
    this.deviceKey = deviceKeyHex ? Buffer.from(deviceKeyHex, 'hex') : Buffer.alloc(0);
    if (deviceKeyHex && this.deviceKey.length !== 16) {
      throw new Error('Stored device key must be 16 bytes (32 hex characters)');
    }
  }

  get state(): AuthState {
    return this.currentState;
  }

  get authLevel(): number {
    return this.currentAuthLevel;
  }

  get deviceKeyHex(): string {
    return this.deviceKey.toString('hex');
  }

  onStateChange(listener: (state: AuthState) => void): void {
    this.stateListener = listener;
  }

  reset(): void {
    this.currentState = AuthState.WaitingForNonce;
  }

  /** Notification on characteristicAuth. */
  handleAuthNotification(data: Buffer): void {
    if (data.length === 20 && data[0] === 0x01) {
      // The same nonce delivered twice (Homey can hand a notification over more than once) needs no new answer.
      if (this.nonce.equals(data)) {
        this.duplicateNonceCount++;
        return;
      }
      this.nonce = Buffer.from(data);
      this.nonceCount++;
      // A new, different nonce is reported again (force), so the login is answered with the newest nonce.
      this.setState(this.deviceKey.length > 0 ? AuthState.GotDeviceKey : AuthState.GotNonce, true);
    } else if (data.length >= 3 && data[0] === 0x04) {
      if (data[2] === 0x02) {
        this.currentAuthLevel = data[1];
        this.setState(this.currentAuthLevel > 0 ? AuthState.AuthSuccess : AuthState.ConfirmWaiting);
      } else {
        this.nonce = Buffer.alloc(0);
        this.setState(AuthState.AuthError);
      }
    } else if (data.length >= 19 && data[0] === 0x06 && data[1] === 0x00 && data[2] === 0x00) {
      this.deviceKey = Buffer.from(data.subarray(3, 19));
      this.setState(AuthState.GotDeviceKey);
    }
  }

  /** Notification on characteristicAuthAndService (byte 0 = RSSI, byte 1 bit 0 = button confirmed). */
  handleServiceNotification(data: Buffer): void {
    if (data.length < 2) return;
    if (this.currentState < AuthState.Confirmed && (data[1] & 0x01) === 1) {
      this.setState(AuthState.Confirmed);
    }
  }

  /** Asks the device to send its pairing key (after the button press). */
  keyRequestBuffer(): Buffer {
    const buffer = Buffer.alloc(20);
    buffer[0] = 0x05;
    return buffer;
  }

  /** Challenge response for the given auth level (0 = pairing, 1 = normal login with device key). */
  challengeResponse(authLevel: number): Buffer {
    if (this.nonce.length < 17) throw new Error('No nonce received from device');
    const levelByte = authLevel === 0 ? 15 : authLevel;
    const plain = Buffer.concat([this.nonce.subarray(2, 17), Buffer.from([levelByte])]);
    const key = authLevel === 1 ? this.deviceKey : AUTH_LEVEL_KEYS[authLevel];
    if (!key || key.length !== 16) throw new Error(`No key available for auth level ${authLevel}`);

    const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
    cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([Buffer.from([0x03, authLevel]), encrypted, Buffer.from([0x00, 0x00])]);
  }

  private setState(newState: AuthState, force = false): void {
    if (this.currentState === newState && !force) return;
    this.currentState = newState;
    this.stateListener?.(newState);
  }
}

// ---------------------------------------------------------------------------
// Device state (characteristic fdce2345, 20 bytes, read/write)
// ---------------------------------------------------------------------------

export const DEVICE_STATE_LENGTH = 20;

/**
 * Device state for humidifier-class devices (W400).
 * Fields that the app does not change are kept as read, so a write sends them back unchanged,
 * except the bits pyboneco always writes as 0 (byte 3 and byte 16 bit 5).
 */
export class DeviceState {
  operatingMode: OperationMode;
  modeStatus: ModeStatus;
  fanLevel: number;
  fanMode: number;
  timer: number;
  alwaysHistoryActive: number;
  locked: boolean;
  enabled: boolean;
  unusedFlags: number;
  targetHumidity: number;
  changeFilterNeeded: boolean;
  changeIssNeeded: boolean;
  cleaningNeeded: boolean;
  changeWaterNeeded: boolean;
  /** Unix timestamps (seconds) of the next due date; 0 = not set. */
  reminderFilterTimestamp: number;
  reminderIssTimestamp: number;
  reminderCleanTimestamp: number;
  onOffTimerHours: number;
  cleanModeSupport: boolean;
  onOffTimerStatus: TimerStatus;
  onOffTimerMinutes: number;
  minLedBrightness: number;
  maxLedBrightness: number;

  constructor(data: Buffer) {
    if (data.length < DEVICE_STATE_LENGTH) {
      throw new Error(`Device state must be ${DEVICE_STATE_LENGTH} bytes, got ${data.length}`);
    }
    const fanByte = data[0];
    this.operatingMode = (fanByte & 0x3) as OperationMode;
    this.modeStatus = ((fanByte >> 2) & 0x3) as ModeStatus;
    this.fanLevel = (fanByte >> 4) & 0x7;
    this.fanMode = (fanByte >> 7) & 0x1;

    const flagsByte = data[1];
    this.timer = flagsByte & 1;
    this.alwaysHistoryActive = (flagsByte >> 1) & 1;
    this.locked = ((flagsByte >> 2) & 1) === 1;
    this.enabled = ((flagsByte >> 3) & 1) === 1;
    this.unusedFlags = (flagsByte >> 4) & 0xF;

    this.targetHumidity = data[2];

    const reminderByte = data[3];
    this.changeFilterNeeded = ((reminderByte >> 4) & 1) === 1;
    this.changeIssNeeded = ((reminderByte >> 5) & 1) === 1;
    this.cleaningNeeded = ((reminderByte >> 6) & 1) === 1;
    this.changeWaterNeeded = ((reminderByte >> 7) & 1) === 1;

    this.reminderFilterTimestamp = data.readUInt32LE(4);
    this.reminderIssTimestamp = data.readUInt32LE(8);
    this.reminderCleanTimestamp = data.readUInt32LE(12);

    const timerByte = data[16];
    this.onOffTimerHours = timerByte & 31;
    this.cleanModeSupport = ((timerByte >> 5) & 1) === 1;
    this.onOffTimerStatus = ((timerByte >> 6) & 3) as TimerStatus;
    this.onOffTimerMinutes = data[17];
    this.minLedBrightness = data[18];
    this.maxLedBrightness = data[19];
  }

  clone(): DeviceState {
    const copy = new DeviceState(Buffer.alloc(DEVICE_STATE_LENGTH));
    Object.assign(copy, this);
    return copy;
  }

  setTargetHumidity(percent: number): void {
    const rounded = Math.round(percent);
    if (rounded < MIN_TARGET_HUMIDITY || rounded > MAX_TARGET_HUMIDITY) {
      throw new Error(`Target humidity must be between ${MIN_TARGET_HUMIDITY} and ${MAX_TARGET_HUMIDITY} %`);
    }
    this.targetHumidity = rounded;
  }

  /** Like pyboneco: setting a fan level switches the mode to custom ("normal"). */
  setFanLevel(level: number): void {
    const rounded = Math.round(level);
    this.fanLevel = Math.max(MIN_FAN_LEVEL, Math.min(rounded, MAX_FAN_LEVEL));
    this.modeStatus = ModeStatus.Custom;
  }

  /** Reset a reminder: next due date = now + period. */
  resetCleanReminder(now = new Date()): void {
    this.reminderCleanTimestamp = Math.floor(now.getTime() / 1000) + CLEAN_PERIOD_DAYS * 86400;
  }

  resetIssReminder(now = new Date()): void {
    this.reminderIssTimestamp = Math.floor(now.getTime() / 1000) + ISS_REPLACE_PERIOD_DAYS * 86400;
  }

  /** Whole days until a reminder is due (negative when overdue), or null when not set. */
  static daysUntil(timestamp: number, now = new Date()): number | null {
    if (!timestamp) return null;
    return Math.floor((timestamp * 1000 - now.getTime()) / 86400000);
  }

  toBuffer(): Buffer {
    const buffer = Buffer.alloc(DEVICE_STATE_LENGTH);
    buffer[0] = ((this.fanMode & 1) << 7)
      | ((this.fanLevel & 7) << 4)
      | ((this.modeStatus & 3) << 2)
      | (this.operatingMode & 3);
    buffer[1] = ((this.unusedFlags & 0xF) << 4)
      | ((this.enabled ? 1 : 0) << 3)
      | ((this.locked ? 1 : 0) << 2)
      | ((this.alwaysHistoryActive & 1) << 1)
      | (this.timer & 1);
    buffer[2] = this.targetHumidity;
    buffer[3] = 0;
    buffer.writeUInt32LE(this.reminderFilterTimestamp >>> 0, 4);
    buffer.writeUInt32LE(this.reminderIssTimestamp >>> 0, 8);
    buffer.writeUInt32LE(this.reminderCleanTimestamp >>> 0, 12);
    buffer[16] = ((this.onOffTimerStatus & 3) << 6) | (this.onOffTimerHours & 31);
    buffer[17] = this.onOffTimerMinutes;
    buffer[18] = this.minLedBrightness;
    buffer[19] = this.maxLedBrightness;
    return buffer;
  }
}

// ---------------------------------------------------------------------------
// Device info (characteristic fdce2346, read only)
// ---------------------------------------------------------------------------

export interface DeviceInfo {
  deviceType: number;
  noWater: boolean;
  noFilter: boolean;
  frontCoverError: boolean;
  humPackError: boolean;
  fdsConfigError: boolean;
  fdsLogError: boolean;
  fdsStateError: boolean;
  temperature: number | null;
  humidity: number | null;
  serialNumber: number;
  factoryNumber: number;
  softwareVersion: string;
  hardwareVersion: string;
}

export function parseDeviceInfo(data: Buffer): DeviceInfo {
  if (data.length < 19) throw new Error(`Device info must be at least 19 bytes, got ${data.length}`);
  const flags = data[1];
  const hardwareByte = data[18];
  return {
    deviceType: data[0],
    fdsConfigError: (flags & 1) === 1,
    fdsLogError: ((flags >> 1) & 1) === 1,
    fdsStateError: ((flags >> 2) & 1) === 1,
    noWater: ((flags >> 3) & 1) === 1,
    noFilter: ((flags >> 4) & 1) === 1,
    frontCoverError: ((flags >> 5) & 1) === 1,
    humPackError: ((flags >> 7) & 1) === 1,
    temperature: data[2] === 255 ? null : data[2],
    humidity: data[3] === 255 ? null : data[3],
    serialNumber: readUnsignedLittleEndian(data, 8, 6),
    factoryNumber: data.readUInt16LE(14),
    softwareVersion: buildSoftwareVersion(data[17], data[16]),
    hardwareVersion: hardwareByte === 0 ? '1.0' : `${(hardwareByte >> 4) & 0xF}.${hardwareByte & 0xF}`,
  };
}

/** Device type numbers that are a W400 (2 = W400, 8 = W400 CN). */
export const W400_DEVICE_TYPES = [2, 8];

export function parseDeviceName(data: Buffer): string {
  return data.toString('utf8').replace(/\0/g, '').trim();
}
