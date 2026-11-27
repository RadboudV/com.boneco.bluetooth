import BonecoDevice from '../../lib/boneco-device';
import { DeviceFamily } from '../../lib/models';

/** BONECO H700 hybrid humidifier / purifier. All logic is in lib/boneco-device.ts. */
class BonecoH700Device extends BonecoDevice {
  get family(): DeviceFamily {
    return DeviceFamily.TopClimate;
  }
}

module.exports = BonecoH700Device;
