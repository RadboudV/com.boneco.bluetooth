/*
 * Unit tests for lib/protocol.ts. Run with: npx tsx test/protocol.test.ts
 * Expected values are derived by hand from the pyboneco source (byte layouts) and,
 * for the AES challenge, from an independent AES-128-ECB computation.
 */

import assert from 'assert/strict';
import crypto from 'crypto';
import {
  AuthSession, AuthState, DeviceState, ModeStatus, OperationMode, TimerStatus,
  parseAdvertisement, parseDeviceInfo, buildSoftwareVersion, normalizeUuid, modeStatusFromId, MODE_IDS,
  particleLevelFromRaw, operatingModeFromId, RESET_COUNTER_VALUE,
} from '../lib/protocol';
import { maskKey, loginMessageForLog } from '../lib/known-keys';
import { widgetStateFrom } from '../lib/widget-state';
import {
  DeviceFamily, modelForDeviceType, modelForLocalName, modelNumberForDeviceType, productIdsForDeviceType,
} from '../lib/models';

let testCount = 0;
function test(name: string, body: () => void): void {
  body();
  testCount++;
  console.log(`ok - ${name}`);
}

function aesEcb(key: Buffer, block: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

test('software version is built from nibbles', () => {
  assert.equal(buildSoftwareVersion(0x12, 0x34), '1.234');
  assert.equal(buildSoftwareVersion(0x01, 0x05), '0.105');
});

test('uuid normalisation', () => {
  assert.equal(normalizeUuid('FDCE2345-1013-4120-B919-1DBB32A2D132'), 'fdce234510134120b9191dbb32a2d132');
  assert.equal(normalizeUuid('00002A26-0000-1000-8000-00805F9B34FB'), '2a26');
  assert.equal(normalizeUuid('2A26'), '2a26');
});

test('advertisement with and without company id prefix', () => {
  const payload = Buffer.from([66, 0, 0x34, 0x12, 0xE9, 0x07, 5, 17, 0x01]);
  const withPrefix = Buffer.concat([Buffer.from([0x99, 0x02]), payload]);
  for (const data of [payload, withPrefix]) {
    const parsed = parseAdvertisement(data);
    assert.equal(parsed.isBonecoDevice, true);
    assert.equal(parsed.pairingActive, true);
    assert.equal(parsed.serviceMode, false);
    assert.equal(parsed.softwareVersion, '1.234');
  }
  assert.equal(parseAdvertisement(Buffer.from([66, 0, 0, 0, 0, 0, 0, 0, 0x02])).pairingActive, false);
  assert.equal(parseAdvertisement(Buffer.from([66, 0, 0, 0, 0, 0, 0, 0, 0x02])).serviceMode, true);
  assert.equal(parseAdvertisement(Buffer.from([65, 0, 0, 0, 0, 0, 0, 0, 0x01])).isBonecoDevice, false);
  assert.equal(parseAdvertisement(undefined).isBonecoDevice, false);
});

test('auth: normal login with stored key', () => {
  const deviceKey = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const session = new AuthSession(deviceKey.toString('hex'));
  const states: AuthState[] = [];
  session.onStateChange((state) => states.push(state));

  const nonce = Buffer.alloc(20);
  nonce[0] = 0x01;
  for (let index = 1; index < 20; index++) nonce[index] = index * 7;
  session.handleAuthNotification(nonce);
  assert.equal(session.state, AuthState.GotDeviceKey);

  const response = session.challengeResponse(1);
  assert.equal(response.length, 20);
  assert.equal(response[0], 0x03);
  assert.equal(response[1], 1);
  const expectedPlain = Buffer.concat([nonce.subarray(2, 17), Buffer.from([1])]);
  assert.deepEqual(response.subarray(2, 18), aesEcb(deviceKey, expectedPlain));
  assert.deepEqual(response.subarray(18), Buffer.from([0, 0]));

  session.handleAuthNotification(Buffer.from([0x04, 0x01, 0x02]));
  assert.equal(session.state, AuthState.AuthSuccess);
  assert.equal(session.authLevel, 1);
  assert.deepEqual(states, [AuthState.GotDeviceKey, AuthState.AuthSuccess]);
});

test('auth: first pairing flow', () => {
  const session = new AuthSession();
  const nonce = Buffer.alloc(20, 0xAB);
  nonce[0] = 0x01;
  session.handleAuthNotification(nonce);
  assert.equal(session.state, AuthState.GotNonce);

  const levelZero = session.challengeResponse(0);
  const levelZeroKey = Buffer.from('00000102010201020102010201020102', 'hex');
  const expectedPlain = Buffer.concat([nonce.subarray(2, 17), Buffer.from([15])]);
  assert.deepEqual(levelZero.subarray(0, 2), Buffer.from([0x03, 0x00]));
  assert.deepEqual(levelZero.subarray(2, 18), aesEcb(levelZeroKey, expectedPlain));

  session.handleAuthNotification(Buffer.from([0x04, 0x00, 0x02]));
  assert.equal(session.state, AuthState.ConfirmWaiting);

  session.handleServiceNotification(Buffer.from([0xC4, 0x00]));
  assert.equal(session.state, AuthState.ConfirmWaiting, 'no button press yet');
  session.handleServiceNotification(Buffer.from([0xC4, 0x01]));
  assert.equal(session.state, AuthState.Confirmed);

  assert.deepEqual(session.keyRequestBuffer(), Buffer.concat([Buffer.from([0x05]), Buffer.alloc(19)]));

  const keyMessage = Buffer.concat([Buffer.from([0x06, 0x00, 0x00]), Buffer.from('0102030405060708090a0b0c0d0e0f10', 'hex'), Buffer.from([0])]);
  session.handleAuthNotification(keyMessage);
  assert.equal(session.state, AuthState.GotDeviceKey);
  assert.equal(session.deviceKeyHex, '0102030405060708090a0b0c0d0e0f10');
});

test('auth: rejected response gives AuthError', () => {
  const session = new AuthSession('00112233445566778899aabbccddeeff');
  const nonce = Buffer.alloc(20, 1);
  session.handleAuthNotification(nonce);
  session.handleAuthNotification(Buffer.from([0x04, 0x00, 0x01]));
  assert.equal(session.state, AuthState.AuthError);
  assert.equal(session.refusalCode, 0x01);
  assert.throws(() => session.challengeResponse(1), /No nonce/);
});

test('device state parse', () => {
  const raw = Buffer.alloc(20);
  // fan byte: fanMode 1, fan level 5, mode status Sleep(3), operating mode Humidifier(1)
  raw[0] = (1 << 7) | (5 << 4) | (3 << 2) | 1;
  // flags: unused 0b1010, on, locked, history 0, timer 1
  raw[1] = (0b1010 << 4) | (1 << 3) | (1 << 2) | 1;
  raw[2] = 45;
  raw[3] = (1 << 6) | (1 << 5); // clean + change ISS needed
  raw.writeUInt32LE(1800000000, 4);
  raw.writeUInt32LE(1800000100, 8);
  raw.writeUInt32LE(1800000200, 12);
  raw[16] = (TimerStatus.ActiveOn << 6) | (1 << 5) | 7;
  raw[17] = 30;
  raw[18] = 10;
  raw[19] = 90;

  const state = new DeviceState(raw);
  assert.equal(state.fanMode, 1);
  assert.equal(state.fanLevel, 5);
  assert.equal(state.modeStatus, ModeStatus.Sleep);
  assert.equal(state.operatingMode, OperationMode.Humidifier);
  assert.equal(state.enabled, true);
  assert.equal(state.locked, true);
  assert.equal(state.timer, 1);
  assert.equal(state.unusedFlags, 0b1010);
  assert.equal(state.targetHumidity, 45);
  assert.equal(state.cleaningNeeded, true);
  assert.equal(state.changeIssNeeded, true);
  assert.equal(state.changeWaterNeeded, false);
  assert.equal(state.reminderCleanValue, 1800000200);
  assert.equal(state.onOffTimerStatus, TimerStatus.ActiveOn);
  assert.equal(state.onOffTimerHours, 7);
  assert.equal(state.cleanModeSupport, true);

  // Round trip: identical except byte 3 (always 0) and byte 16 bit 5 (always 0), as in pyboneco.
  const written = state.toBuffer();
  const expected = Buffer.from(raw);
  expected[3] = 0;
  expected[16] &= ~(1 << 5);
  assert.deepEqual(written, expected);
});

test('device state changes', () => {
  const raw = Buffer.alloc(20);
  raw[0] = (2 << 4) | (ModeStatus.Auto << 2) | OperationMode.Humidifier;
  raw[2] = 50;
  const state = new DeviceState(raw);

  const changed = state.clone();
  changed.enabled = true;
  changed.setTargetHumidity(55);
  changed.setFanLevel(9);
  assert.equal(changed.fanLevel, 6, 'clamped to max');
  assert.equal(changed.modeStatus, ModeStatus.Custom, 'fan level switches to custom');
  assert.equal(state.modeStatus, ModeStatus.Auto, 'clone is independent');

  const written = changed.toBuffer();
  assert.equal(written[0], (6 << 4) | (ModeStatus.Custom << 2) | OperationMode.Humidifier);
  assert.equal(written[1], 1 << 3);
  assert.equal(written[2], 55);
  assert.throws(() => changed.setTargetHumidity(80));
  assert.throws(() => changed.setTargetHumidity(20));

  const now = new Date('2026-01-01T00:00:00Z');
  changed.resetCleanReminder(now);
  assert.equal(changed.reminderCleanValue, Math.floor(now.getTime() / 1000) + 14 * 86400);
  assert.equal(DeviceState.daysUntil(changed.reminderCleanValue, now), 14);
  assert.equal(DeviceState.daysUntil(0, now), null);
});

test('mode ids', () => {
  assert.equal(modeStatusFromId('sleep'), ModeStatus.Sleep);
  assert.equal(MODE_IDS[ModeStatus.Custom], 'normal');
  assert.throws(() => modeStatusFromId('turbo'));
});

test('device info parse', () => {
  const raw = Buffer.alloc(19);
  raw[0] = 2; // W400
  raw[1] = (1 << 3) | (1 << 7); // no water + hum pack error
  raw[2] = 21;
  raw[3] = 48;
  raw.writeUInt16LE(65535, 4);
  raw.writeUInt16LE(65535, 6);
  raw.writeUIntLE(123456789012, 8, 6);
  raw.writeUInt16LE(77, 14);
  raw[16] = 0x34;
  raw[17] = 0x12;
  raw[18] = 0x21;
  const info = parseDeviceInfo(raw);
  assert.equal(info.deviceType, 2);
  assert.equal(info.noWater, true);
  assert.equal(info.humPackError, true);
  assert.equal(info.noFilter, false);
  assert.equal(info.temperature, 21);
  assert.equal(info.humidity, 48);
  assert.equal(info.serialNumber, 123456789012);
  assert.equal(info.factoryNumber, 77);
  assert.equal(info.softwareVersion, '1.234');
  assert.equal(info.hardwareVersion, '2.1');

  raw[2] = 255;
  raw[3] = 255;
  raw[18] = 0;
  const unknown = parseDeviceInfo(raw);
  assert.equal(unknown.temperature, null);
  assert.equal(unknown.humidity, null);
  assert.equal(unknown.hardwareVersion, '1.0');
});


// ---------------------------------------------------------------------------
// Other families (H300-H700, fans) and LED brightness
// ---------------------------------------------------------------------------

function stateBytes(overrides: Record<number, number> = {}): Buffer {
  const bytes = Buffer.alloc(20);
  for (const [offset, value] of Object.entries(overrides)) bytes[Number(offset)] = value;
  return bytes;
}

test('models: device types and advertised names map to the right family', () => {
  assert.equal(modelForDeviceType(2)?.family, DeviceFamily.Humidifier);
  assert.equal(modelForDeviceType(3)?.productId, 'H400');
  assert.equal(modelNumberForDeviceType(3), 'H400', 'the internal H500 is not named');
  assert.equal(modelNumberForDeviceType(6), 'H600', 'a type only an internal model reports keeps its number');
  assert.equal(modelNumberForDeviceType(14), 'H700');
  assert.equal(modelForDeviceType(15)?.family, DeviceFamily.SimpleClimate);
  assert.equal(modelForDeviceType(13)?.family, DeviceFamily.TopClimate);
  assert.equal(modelForDeviceType(12)?.family, DeviceFamily.AirFan);
  assert.equal(modelForDeviceType(10), undefined);
  assert.equal(modelForLocalName('H700 US')?.deviceType, 14);
  assert.equal(modelForLocalName('w400')?.family, DeviceFamily.Humidifier);
  assert.equal(modelForLocalName('F2X5')?.productId, 'F225');
  assert.equal(modelForLocalName('H320 something')?.productId, 'H320');
  assert.equal(modelForLocalName(''), undefined);
  assert.equal(modelForLocalName('Unknown'), undefined);
});

test('air fan: byte 0 is the speed (up to 32), round trip unchanged', () => {
  // speed 25, target humidity byte 0x37 kept as read, on
  const raw = stateBytes({ 0: 25, 1: 0x08, 2: 0x37, 18: 10, 19: 90 });
  const state = new DeviceState(raw, DeviceFamily.AirFan);
  assert.equal(state.fanLevel, 25);
  assert.equal(state.operatingMode, OperationMode.None);
  assert.equal(state.enabled, true);
  assert.equal(state.maxFanLevel, 32);
  assert.deepEqual(state.toBuffer(), raw);
  state.setFanLevel(40);
  assert.equal(state.fanLevel, 32);
  assert.equal(state.toBuffer()[0], 32);
  assert.throws(() => state.setTargetHumidity(50));
});

test('simple climate: operating mode and purifier allows Normal only', () => {
  // hybrid (3), auto (1 << 2), fan level 2 (2 << 4)
  const state = new DeviceState(stateBytes({ 0: 3 | (1 << 2) | (2 << 4), 2: 50 }), DeviceFamily.SimpleClimate);
  assert.equal(state.operatingMode, OperationMode.Hybrid);
  assert.equal(state.modeStatus, ModeStatus.Auto);
  state.setOperatingMode(operatingModeFromId('purifier'));
  assert.equal(state.operatingMode, OperationMode.Purifier);
  assert.equal(state.modeStatus, ModeStatus.Custom, 'auto is not offered in purifier mode');
  assert.throws(() => state.setModeStatus(ModeStatus.Sleep));
  assert.equal(state.toBuffer()[0], 2 | (0 << 2) | (2 << 4));

  const w400 = new DeviceState(stateBytes({ 0: 1 }), DeviceFamily.Humidifier);
  assert.throws(() => w400.setOperatingMode(OperationMode.Hybrid));
});

test('top climate (H700): purifier keeps all modes; reminders are counters', () => {
  const raw = stateBytes({ 0: 2 | (3 << 2) });
  raw.writeUInt32LE(1440 * 100, 4); // filter: 100 days of operation
  raw.writeUInt32LE(0, 8);
  raw.writeUInt32LE(1440 * 15, 12); // cleaning: 15 days, overdue by 1
  const state = new DeviceState(raw, DeviceFamily.TopClimate);
  assert.equal(state.modeStatus, ModeStatus.Sleep);
  state.setModeStatus(ModeStatus.Baby);
  assert.equal(state.modeStatus, ModeStatus.Baby);
  assert.equal(state.daysUntilReminder('filter'), 265);
  assert.equal(state.daysUntilReminder('iss'), 365);
  assert.equal(state.daysUntilReminder('cleaning'), -1);
  assert.deepEqual(state.toBuffer().subarray(4, 16), raw.subarray(4, 16), 'counters are written back unchanged');
  state.resetReminder('filter');
  assert.equal(state.toBuffer().readUInt32LE(4), RESET_COUNTER_VALUE);
  assert.equal(state.toBuffer().readUInt32LE(12), 1440 * 15);
});

test('filter reminder reset on due-date devices', () => {
  const now = new Date('2026-11-27T10:00:00Z');
  const state = new DeviceState(stateBytes(), DeviceFamily.SimpleClimate);
  assert.equal(state.daysUntilReminder('filter', now), null);
  state.resetReminder('filter', now);
  assert.equal(state.daysUntilReminder('filter', now), 365);
});

test('LED brightness limits are clamped and ordered', () => {
  const state = new DeviceState(stateBytes({ 18: 5, 19: 80 }));
  assert.equal(state.minLedBrightness, 5);
  assert.equal(state.maxLedBrightness, 80);
  state.setLedBrightness(-3, 140);
  assert.equal(state.toBuffer()[18], 0);
  assert.equal(state.toBuffer()[19], 100);
  assert.throws(() => state.setLedBrightness(60, 40));
});

test('device info: particle level, VOC and fan error (pyboneco thresholds)', () => {
  assert.equal(particleLevelFromRaw(0), null);
  assert.equal(particleLevelFromRaw(65535), null);
  assert.equal(particleLevelFromRaw(1), 1);
  assert.equal(particleLevelFromRaw(324), 1);
  assert.equal(particleLevelFromRaw(325), 2);
  assert.equal(particleLevelFromRaw(1200), 2);
  assert.equal(particleLevelFromRaw(1500), 3);
  assert.equal(particleLevelFromRaw(2000), 4);
  assert.equal(particleLevelFromRaw(5000), 5);

  const raw = Buffer.alloc(20);
  raw[0] = 13;
  raw[1] = 0x40 | 0x20; // fan error, front cover
  raw.writeUInt16LE(700, 4);
  raw.writeUInt16LE(123, 6);
  const info = parseDeviceInfo(raw);
  assert.equal(info.deviceType, 13);
  assert.equal(info.fanError, true);
  assert.equal(info.frontCoverError, true);
  assert.equal(info.particleLevel, 2);
  assert.equal(info.voc, 123);
  raw.writeUInt16LE(65535, 6);
  assert.equal(parseDeviceInfo(raw).voc, null);
});


test('device keys are masked in logs: first 4 characters, the rest stars', () => {
  assert.equal(maskKey('61ef63f773db77d2ca9552c1b1792040'), '61ef' + '*'.repeat(28));
  assert.equal(loginMessageForLog('06000061ef63f773db77d2ca9552c1b179204000'), '06000061ef' + '*'.repeat(28) + '00');
  assert.equal(loginMessageForLog('0400020000000000000000000000000000000000'), '0400020000000000000000000000000000000000');
  assert.equal(loginMessageForLog('0101e1304eac240b073b806af4058384241e0000'), '0101e1304eac240b073b806af4058384241e0000');
});

test('widget: running at fan level 4 shows 4 segments, target as whole percent', () => {
  const state = widgetStateFrom({ onoff: true, boneco_fan_level: 4, target_humidity: 0.5, measure_humidity: 45, boneco_mode: 'normal', boneco_operating_mode: null });
  assert.deepEqual(state, { on: true, level: 4, target: 50, humidity: 45, auto: false, standby: false, colour: 'blue' });
});

test('widget: auto mode is solid; standby once humidity has reached the target', () => {
  const below = widgetStateFrom({ onoff: true, boneco_fan_level: 3, target_humidity: 0.5, measure_humidity: 44, boneco_mode: 'auto', boneco_operating_mode: null });
  assert.equal(below.auto, true);
  assert.equal(below.standby, false);
  const reached = widgetStateFrom({ onoff: true, boneco_fan_level: 2, target_humidity: 0.5, measure_humidity: 50, boneco_mode: 'auto', boneco_operating_mode: null });
  assert.equal(reached.standby, true);
  const normalAbove = widgetStateFrom({ onoff: true, boneco_fan_level: 2, target_humidity: 0.5, measure_humidity: 60, boneco_mode: 'normal', boneco_operating_mode: null });
  assert.equal(normalAbove.standby, false, 'standby only exists in auto mode');
});

test('widget: off shows no segments, no humidity and no mode, but keeps the target', () => {
  const state = widgetStateFrom({ onoff: false, boneco_fan_level: 4, target_humidity: 0.6, measure_humidity: 45, boneco_mode: 'auto', boneco_operating_mode: null });
  assert.deepEqual(state, { on: false, level: 0, target: 60, humidity: null, auto: false, standby: false, colour: 'blue' });
});

test('widget: missing values stay unknown and the level is clamped to the dial', () => {
  const state = widgetStateFrom({ onoff: true, boneco_fan_level: null, target_humidity: null, measure_humidity: null, boneco_mode: null, boneco_operating_mode: null });
  assert.deepEqual(state, { on: true, level: 0, target: null, humidity: null, auto: false, standby: false, colour: 'blue' });
  assert.equal(widgetStateFrom({ onoff: true, boneco_fan_level: 9, target_humidity: 0.5, measure_humidity: 40, boneco_mode: 'auto', boneco_operating_mode: null }).level, 6);
  assert.equal(widgetStateFrom({ onoff: true, boneco_fan_level: 3, target_humidity: 0.5, measure_humidity: null, boneco_mode: 'auto', boneco_operating_mode: null }).standby, false);
});

test('models: type 3 is both H400 and H500, other types one model', () => {
  assert.deepEqual(productIdsForDeviceType(3), ['H400', 'H500']);
  assert.deepEqual(productIdsForDeviceType(1), ['H300']);
  assert.deepEqual(productIdsForDeviceType(15), ['H320']);
  assert.deepEqual(productIdsForDeviceType(99), []);
});

test('widget: dial colour follows the operating mode (blue humidify, green purify, white hybrid)', () => {
  const base = { onoff: true, boneco_fan_level: 3, target_humidity: 0.5, measure_humidity: 45, boneco_mode: 'normal' };
  assert.equal(widgetStateFrom({ ...base, boneco_operating_mode: 'humidifier' }).colour, 'blue');
  assert.equal(widgetStateFrom({ ...base, boneco_operating_mode: 'purifier' }).colour, 'green');
  assert.equal(widgetStateFrom({ ...base, boneco_operating_mode: 'hybrid' }).colour, 'white');
  assert.equal(widgetStateFrom({ ...base, boneco_operating_mode: null }).colour, 'blue', 'the W400 has no operating mode');
});

console.log(`\n${testCount} tests passed`);
