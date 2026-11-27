import BonecoDevice from '../../lib/boneco-device';
import { DeviceFamily } from '../../lib/models';

/** BONECO F225 / F235 / X500 fan (experimental). All logic is in lib/boneco-device.ts. */
class BonecoFanDevice extends BonecoDevice {
  get family(): DeviceFamily {
    return DeviceFamily.AirFan;
  }
}

module.exports = BonecoFanDevice;
