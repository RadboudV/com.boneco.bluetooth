import BonecoDevice from '../../lib/boneco-device';
import { DeviceFamily } from '../../lib/models';

/** BONECO H300-H600 hybrid humidifier / purifier. All logic is in lib/boneco-device.ts. */
class BonecoClimateDevice extends BonecoDevice {
  get family(): DeviceFamily {
    return DeviceFamily.SimpleClimate;
  }
}

module.exports = BonecoClimateDevice;
