import BonecoDriver from '../../lib/boneco-driver';
import { DeviceFamily } from '../../lib/models';

/** BONECO W400 air washer. Pairing and repair are in lib/boneco-driver.ts. */
class BonecoW400Driver extends BonecoDriver {
  get family(): DeviceFamily {
    return DeviceFamily.Humidifier;
  }
}

module.exports = BonecoW400Driver;
