/*
 * Simulated W400 over a fake Homey BLE manager, to exercise the full pairing and
 * login flow of lib/connection.ts. Run with: npx tsx test/connection.test.ts
 */

import assert from 'assert/strict';
import crypto from 'crypto';
import {
  BonecoConnection, BleAdvertisementLike, BleCharacteristicLike, BleManagerLike, BleServiceLike,
} from '../lib/connection';
import { DeviceState, UUIDS, normalizeUuid } from '../lib/protocol';

const LEVEL_ZERO_KEY = Buffer.from('00000102010201020102010201020102', 'hex');

function aesEcb(key: Buffer, block: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}

class FakeCharacteristic implements BleCharacteristicLike {
  value = Buffer.alloc(0);
  private listener?: (data: Buffer) => void;
  onWrite?: (data: Buffer) => void;
  onSubscribe?: () => void;

  constructor(public uuid: string) {}

  async read(): Promise<Buffer> { return Buffer.from(this.value); }

  async write(data: Buffer): Promise<void> {
    this.value = Buffer.from(data);
    setImmediate(() => this.onWrite?.(data));
  }

  async subscribeToNotifications(callback: (data: Buffer) => void): Promise<void> {
    this.listener = callback;
    setImmediate(() => this.onSubscribe?.());
  }

  async unsubscribeFromNotifications(): Promise<void> { this.listener = undefined; }

  notify(data: Buffer): void { this.listener?.(data); }
}

/** Behaves like the W400 auth protocol as implemented by pyboneco's counterpart. */
class FakeW400 {
  deviceKey = crypto.randomBytes(16);
  pairingMode = false;
  buttonPressed = false;
  connections = 0;
  disconnects = 0;
  readonly auth = new FakeCharacteristic(UUIDS.characteristicAuth.toUpperCase());
  readonly authAndService = new FakeCharacteristic(normalizeUuid(UUIDS.characteristicAuthAndService));
  readonly state = new FakeCharacteristic(normalizeUuid(UUIDS.characteristicDeviceState));
  readonly info = new FakeCharacteristic(normalizeUuid(UUIDS.characteristicDeviceInfo));
  readonly name = new FakeCharacteristic(normalizeUuid(UUIDS.characteristicDeviceName));
  private nonce = Buffer.alloc(20);

  constructor() {
    const stateBytes = Buffer.alloc(20);
    stateBytes[0] = (3 << 4) | (1 << 2) | 1; // fan 3, auto, humidifier
    stateBytes[2] = 50;
    this.state.value = stateBytes;
    const infoBytes = Buffer.alloc(19);
    infoBytes[0] = 2;
    infoBytes[2] = 20;
    infoBytes[3] = 41;
    this.info.value = infoBytes;
    this.name.value = Buffer.concat([Buffer.from('W400'), Buffer.alloc(4)]);

    this.auth.onSubscribe = () => {
      this.nonce = Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(19)]);
      this.auth.notify(this.nonce);
    };
    this.auth.onWrite = (data) => this.handleAuthWrite(data);
  }

  private expected(level: number, key: Buffer): Buffer {
    const levelByte = level === 0 ? 15 : level;
    return aesEcb(key, Buffer.concat([this.nonce.subarray(2, 17), Buffer.from([levelByte])]));
  }

  private handleAuthWrite(data: Buffer): void {
    if (data[0] === 0x03 && data[1] === 0x00) {
      const valid = this.pairingMode && data.subarray(2, 18).equals(this.expected(0, LEVEL_ZERO_KEY));
      this.auth.notify(Buffer.from([0x04, 0x00, valid ? 0x02 : 0x01]));
      if (valid && this.buttonPressed) setTimeout(() => this.authAndService.notify(Buffer.from([0xC0, 0x01])), 20);
    } else if (data[0] === 0x05) {
      this.auth.notify(Buffer.concat([Buffer.from([0x06, 0x00, 0x00]), this.deviceKey, Buffer.from([0x00])]));
    } else if (data[0] === 0x03 && data[1] === 0x01) {
      const valid = data.subarray(2, 18).equals(this.expected(1, this.deviceKey));
      this.auth.notify(Buffer.from([0x04, valid ? 0x01 : 0x00, valid ? 0x02 : 0x01]));
    }
  }

  manager(): BleManagerLike {
    const services: BleServiceLike[] = [
      { uuid: 'fdce1236', characteristics: [this.auth, this.authAndService], discoverCharacteristics: async () => [] },
      { uuid: 'fdce1234', characteristics: [this.state, this.info, this.name], discoverCharacteristics: async () => [] },
    ];
    const advertisement: BleAdvertisementLike = {
      uuid: 'peripheral-1',
      address: 'aa:bb:cc:dd:ee:ff',
      localName: 'W400',
      get manufacturerData() {
        return Buffer.from([0x99, 0x02, 66, 0, 0x34, 0x12, 0xE9, 0x07, 5, 17, fake.pairingMode ? 1 : 0]);
      },
      connect: async () => {
        this.connections++;
        return {
          discoverAllServicesAndCharacteristics: async () => services,
          disconnect: async () => { this.disconnects++; },
        };
      },
    };
    return {
      discover: async () => [advertisement],
      find: async () => advertisement,
    };
  }
}

const fake = new FakeW400();
const silent = () => undefined;

async function main(): Promise<void> {
  const manager = fake.manager();
  const connection = new BonecoConnection(manager, 'peripheral-1', silent);

  const discovered = await BonecoConnection.discoverDevices(manager);
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].data.pairingActive, false);

  // Pairing without pairing mode is rejected by the device.
  await assert.rejects(connection.pair({ onWaitingForButton: () => undefined }), /rejected/);

  // Pairing with button press.
  fake.pairingMode = true;
  let askedForButton = false;
  const pairResult = await connection.pair({
    onWaitingForButton: () => {
      askedForButton = true;
      fake.buttonPressed = true;
      setTimeout(() => fake.authAndService.notify(Buffer.from([0xC0, 0x01])), 20);
    },
  });
  assert.equal(askedForButton, true);
  assert.equal(pairResult.deviceKeyHex, fake.deviceKey.toString('hex'));
  assert.equal(pairResult.name, 'W400');
  assert.equal(pairResult.info.humidity, 41);
  console.log('ok - pairing with button confirmation returns the device key');

  // Normal login, read and write.
  fake.pairingMode = false;
  const written = await connection.run(pairResult.deviceKeyHex, async (session) => {
    const state = await session.readState();
    assert.equal(state.targetHumidity, 50);
    state.enabled = true;
    state.setTargetHumidity(60);
    await session.writeState(state);
    return new DeviceState(await session.readRawState());
  });
  assert.equal(written.enabled, true);
  assert.equal(written.targetHumidity, 60);
  console.log('ok - login with stored key, read and write state');

  // Wrong key is rejected.
  await assert.rejects(connection.run('00'.repeat(16), async () => undefined), /rejected/);
  console.log('ok - wrong key is rejected');

  // Operations are serialised and always disconnect.
  await Promise.all([
    connection.run(pairResult.deviceKeyHex, async (session) => session.readState()),
    connection.run(pairResult.deviceKeyHex, async (session) => session.readInfo()),
  ]);
  assert.equal(fake.connections, fake.disconnects);
  console.log(`ok - ${fake.connections} connections, all disconnected`);
}

main().then(() => console.log('\nconnection tests passed')).catch((error) => {
  console.error(error);
  process.exit(1);
});
