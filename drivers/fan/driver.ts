import BonecoDriver from '../../lib/boneco-driver';
import { DeviceFamily } from '../../lib/models';

/** BONECO F225 / F235 / X500 fan (experimental). Pairing and repair are in lib/boneco-driver.ts. */
class BonecoFanDriver extends BonecoDriver {
  get family(): DeviceFamily {
    return DeviceFamily.AirFan;
  }
}

module.exports = BonecoFanDriver;
