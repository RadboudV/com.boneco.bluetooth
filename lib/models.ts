/*
 * BONECO Bluetooth models and the device family (protocol variant) each belongs to.
 *
 * From pyboneco by DeKaN (MIT licence), constants.py / device.py:
 * https://github.com/DeKaN/pyboneco
 */

/** Protocol variant; decides how the 20-byte state is read and which features exist. */
export enum DeviceFamily {
  /** W400: humidifier only, modes Normal/Auto/Baby/Sleep. */
  Humidifier = 'humidifier',
  /** H300, H320, H400 (and the internal-only H500, H600): humidifier, purifier or both; filter reminder. */
  SimpleClimate = 'simple_climate',
  /** H700: as SimpleClimate plus particle and VOC sensors; reminders are operating-time counters. */
  TopClimate = 'top_climate',
  /** F225, F235 (and the internal-only X500): fans with 32 speeds, no humidity. */
  AirFan = 'air_fan',
}

export interface BonecoModel {
  /** Byte 0 of the device info characteristic. */
  deviceType: number;
  /** Model number shown to the user, for example "H400". */
  productId: string;
  /** Name the device advertises over Bluetooth, for example "H700 US". */
  productName: string;
  family: DeviceFamily;
  /**
   * Known only from pyboneco's list (which looks taken from the BONECO app), not confirmed as a product:
   * recognised when a device reports this type, but not named in driver names or used for a shared type.
   */
  internal?: true;
}

export const SUPPORTED_MODELS: BonecoModel[] = [
  { deviceType: 1, productId: 'H300', productName: 'H300', family: DeviceFamily.SimpleClimate },
  { deviceType: 2, productId: 'W400', productName: 'W400', family: DeviceFamily.Humidifier },
  { deviceType: 3, productId: 'H400', productName: 'H400', family: DeviceFamily.SimpleClimate },
  { deviceType: 3, productId: 'H500', productName: 'H500', family: DeviceFamily.SimpleClimate, internal: true },
  { deviceType: 5, productId: 'X500', productName: 'X500', family: DeviceFamily.AirFan, internal: true },
  { deviceType: 6, productId: 'H600', productName: 'H600', family: DeviceFamily.SimpleClimate, internal: true },
  { deviceType: 7, productId: 'H300', productName: 'H300 CN', family: DeviceFamily.SimpleClimate },
  { deviceType: 8, productId: 'W400', productName: 'W400 CN', family: DeviceFamily.Humidifier },
  { deviceType: 9, productId: 'H400', productName: 'H400 CN', family: DeviceFamily.SimpleClimate },
  { deviceType: 11, productId: 'F225', productName: 'F2X5', family: DeviceFamily.AirFan },
  { deviceType: 11, productId: 'F225', productName: 'F225', family: DeviceFamily.AirFan },
  { deviceType: 12, productId: 'F235', productName: 'F235', family: DeviceFamily.AirFan },
  { deviceType: 13, productId: 'H700', productName: 'H700', family: DeviceFamily.TopClimate },
  { deviceType: 14, productId: 'H700', productName: 'H700 US', family: DeviceFamily.TopClimate },
  { deviceType: 15, productId: 'H320', productName: 'H320', family: DeviceFamily.SimpleClimate },
  { deviceType: 16, productId: 'H320', productName: 'H320 CN', family: DeviceFamily.SimpleClimate },
];

/** Homey driver id for each family. */
export const DRIVER_ID_BY_FAMILY: Record<DeviceFamily, string> = {
  [DeviceFamily.Humidifier]: 'w400',
  [DeviceFamily.SimpleClimate]: 'climate',
  [DeviceFamily.TopClimate]: 'h700',
  [DeviceFamily.AirFan]: 'fan',
};

/** First model with this device type (H400 and H500 share type 3; the first is used). */
export function modelForDeviceType(deviceType: number): BonecoModel | undefined {
  return SUPPORTED_MODELS.find((model) => model.deviceType === deviceType);
}

/** Model whose advertised name matches the Bluetooth local name (exact, then by model number prefix). */
export function modelForLocalName(localName: string | undefined): BonecoModel | undefined {
  const name = (localName ?? '').trim().toUpperCase();
  if (!name) return undefined;
  return SUPPORTED_MODELS.find((model) => model.productName.toUpperCase() === name)
    ?? SUPPORTED_MODELS.find((model) => name.startsWith(model.productId.toUpperCase()));
}

/** Model numbers that report this device type: one, except type 3 (H400 and H500). */
export function productIdsForDeviceType(deviceType: number): string[] {
  return [...new Set(SUPPORTED_MODELS
    .filter((model) => model.deviceType === deviceType)
    .map((model) => model.productId))];
}

/**
 * Model number shown to the user (device names, the model setting): the confirmed models for this type,
 * so "H400" for type 3 (also the internal H500). A type that only an internal model reports (H600, X500)
 * still shows that model's number, since that is what the device itself reported.
 */
export function modelNumberForDeviceType(deviceType: number): string | undefined {
  const models = SUPPORTED_MODELS.filter((model) => model.deviceType === deviceType);
  const confirmed = models.filter((model) => !model.internal);
  const productIds = [...new Set((confirmed.length > 0 ? confirmed : models).map((model) => model.productId))];
  return productIds.length > 0 ? productIds.join('/') : undefined;
}
