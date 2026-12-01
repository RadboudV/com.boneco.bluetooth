import Homey from 'homey';
import type BonecoDevice from './lib/boneco-device';
import type { WidgetState } from './lib/widget-state';

type DeviceArgs = { device: BonecoDevice } & Record<string, any>;

/** Drivers of humidifying devices: the ones the humidifier widget can show (not the fans). */
const WIDGET_DRIVERS = ['w400', 'climate', 'h700'];
const WIDGET_ID = 'humidifier';

/** The widget part of the SDK (Homey 12.3+), which the app's type package does not describe yet. */
interface WidgetSettingsApi {
  dashboards?: {
    getWidget(id: string): {
      registerSettingAutocompleteListener(
        settingId: string,
        listener: (query: string) => Promise<Array<{ name: string; description?: string; id: string }>>,
      ): unknown;
    };
  };
}

/** Sent to the widget: the device's state plus the labels in the user's language. */
export interface WidgetResponse {
  found: boolean;
  name?: string;
  state?: WidgetState & { available: boolean };
  labels: Record<string, string>;
}

module.exports = class BonecoApp extends Homey.App {
  async onInit(): Promise<void> {
    // A late Bluetooth callback that rejects should be logged, not take the whole app down.
    process.on('unhandledRejection', (reason) => {
      this.error('Unhandled promise rejection:', reason instanceof Error ? reason.stack : reason);
    });
    this.registerFlowCards();
    this.registerWidget();
    this.log(`BONECO app ${this.homey.manifest.version} started`);
  }

  /** The humidifier dashboard widget: its device setting lists this app's humidifiers by name. */
  private registerWidget(): void {
    const dashboards = (this.homey as unknown as WidgetSettingsApi).dashboards;
    if (!dashboards) {
      this.log('Dashboard widgets are not available on this Homey');
      return;
    }
    try {
      dashboards.getWidget(WIDGET_ID).registerSettingAutocompleteListener('device', async (query) => {
        const search = query.trim().toLowerCase();
        return this.widgetDevices()
          .filter((device) => device.getName().toLowerCase().includes(search))
          .map((device) => ({ name: device.getName(), description: `BONECO ${device.modelLabel}`, id: device.getData().id }));
      });
    } catch (error) {
      this.error('Could not register the widget:', error instanceof Error ? error.message : error);
    }
  }

  private widgetDevices(): BonecoDevice[] {
    const drivers = this.homey.drivers.getDrivers();
    return WIDGET_DRIVERS.flatMap((driverId) => (drivers[driverId]?.getDevices() ?? []) as unknown as BonecoDevice[]);
  }

  /** State for the widget (its api.js calls this); `id` is the device id chosen in the widget's settings. */
  getWidgetState(id: unknown): WidgetResponse {
    const labels = Object.fromEntries(
      ['humidity', 'target', 'off', 'auto', 'standby', 'choose_device', 'not_found', 'unavailable']
        .map((key) => [key, this.homey.__(`widget.${key}`)]),
    );
    const device = typeof id === 'string' ? this.widgetDevices().find((candidate) => candidate.getData().id === id) : undefined;
    if (!device) return { found: false, labels };
    return { found: true, name: device.getName(), state: { ...device.widgetState(), available: device.getAvailable() }, labels };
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
