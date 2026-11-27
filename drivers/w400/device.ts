import BonecoDevice from '../../lib/boneco-device';
import { DeviceFamily } from '../../lib/models';

/** BONECO W400 air washer. All logic is in lib/boneco-device.ts. */
class BonecoW400Device extends BonecoDevice {
  get family(): DeviceFamily {
    return DeviceFamily.Humidifier;
  }
}

module.exports = BonecoW400Device;
