import BonecoDriver from '../../lib/boneco-driver';
import { DeviceFamily } from '../../lib/models';

/** BONECO H700 hybrid humidifier / purifier. Pairing and repair are in lib/boneco-driver.ts. */
class BonecoH700Driver extends BonecoDriver {
  get family(): DeviceFamily {
    return DeviceFamily.TopClimate;
  }
}

module.exports = BonecoH700Driver;
