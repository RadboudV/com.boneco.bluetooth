import BonecoDriver from '../../lib/boneco-driver';
import { DeviceFamily } from '../../lib/models';

/** BONECO H300 / H320 / H400 hybrid humidifier / purifier. Pairing and repair are in lib/boneco-driver.ts. */
class BonecoClimateDriver extends BonecoDriver {
  get family(): DeviceFamily {
    return DeviceFamily.SimpleClimate;
  }
}

module.exports = BonecoClimateDriver;
