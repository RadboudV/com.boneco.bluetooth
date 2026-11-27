import Homey from 'homey';
import type BonecoDevice from './lib/boneco-device';

type DeviceArgs = { device: BonecoDevice } & Record<string, any>;

module.exports = class BonecoApp extends Homey.App {
  async onInit(): Promise<void> {
    // A late Bluetooth callback that rejects should be logged, not take the whole app down.
    process.on('unhandledRejection', (reason) => {
      this.error('Unhandled promise rejection:', reason instanceof Error ? reason.stack : reason);
    });
    this.registerFlowCards();
    this.log(`BONECO app ${this.homey.manifest.version} started`);
  }

  /**
   * The flow cards are shared by the drivers (each card's device filter lists the drivers it applies to),
   * so they are registered once here. Target humidity and on/off use Homey's own capability cards.
   */
  private registerFlowCards(): void {
    const flow = this.homey.flow;
    const deviceOf = (args: DeviceArgs) => args.device;

    flow.getConditionCard('water_tank_is_empty')
      .registerRunListener(async (args: DeviceArgs) => deviceOf(args).getCapabilityValue('boneco_alarm_no_water') === true);
    flow.getConditionCard('mode_is')
      .registerRunListener(async (args: DeviceArgs) => deviceOf(args).getCapabilityValue('boneco_mode') === args.mode);
    flow.getConditionCard('operating_mode_is')
      .registerRunListener(async (args: DeviceArgs) => (
        deviceOf(args).getCapabilityValue('boneco_operating_mode') === args.operating_mode));

    flow.getActionCard('set_mode')
      .registerRunListener(async (args: DeviceArgs) => deviceOf(args).applyChanges({ boneco_mode: args.mode }));
    flow.getActionCard('set_operating_mode')
      .registerRunListener(async (args: DeviceArgs) => deviceOf(args).applyChanges({ boneco_operating_mode: args.operating_mode }));
    flow.getActionCard('set_fan_level')
      .registerRunListener(async (args: DeviceArgs) => deviceOf(args).applyChanges({ boneco_fan_level: args.level }));
    flow.getActionCard('set_fan_speed')
      .registerRunListener(async (args: DeviceArgs) => deviceOf(args).applyChanges({ boneco_fan_level: args.speed }));
    flow.getActionCard('reset_cleaning_reminder')
      .registerRunListener(async (args: DeviceArgs) => deviceOf(args).resetReminder('cleaning'));
    flow.getActionCard('reset_iss_reminder')
      .registerRunListener(async (args: DeviceArgs) => deviceOf(args).resetReminder('iss'));
    flow.getActionCard('reset_filter_reminder')
      .registerRunListener(async (args: DeviceArgs) => deviceOf(args).resetReminder('filter'));
  }
};
