/**
 * What the humidifier dashboard widget shows, derived from a device's capability values. Kept free of
 * Homey so it can be unit tested.
 */

/** Number of segments on the dial: one per fan level, as on the device's own ring. */
export const WIDGET_FAN_LEVELS = 6;

/** Capability values the widget is built from (null when the device has no value yet). */
export interface WidgetCapabilityValues {
  onoff: boolean | null;
  boneco_fan_level: number | null;
  /** Homey's target_humidity, stored as a fraction (0.50 = 50 %). */
  target_humidity: number | null;
  /** Whole percent; null while the device is off (it does not measure then). */
  measure_humidity: number | null;
  boneco_mode: string | null;
  /** H300 / H320 / H400 / H700 only: humidifier, purifier or hybrid. */
  boneco_operating_mode: string | null;
}

/** Capabilities whose change should refresh the widget. */
export const WIDGET_CAPABILITIES: ReadonlyArray<keyof WidgetCapabilityValues> = [
  'onoff', 'boneco_fan_level', 'target_humidity', 'measure_humidity', 'boneco_mode', 'boneco_operating_mode',
];

/** Colour of the dial's segments and mode LED, after the operating mode, as on the device. */
export type DialColour = 'blue' | 'green' | 'white';

export interface WidgetState {
  on: boolean;
  /** Lit segments, 0 to WIDGET_FAN_LEVELS (0 while off or unknown). */
  level: number;
  /** Target humidity in whole percent, null when unknown. */
  target: number | null;
  /** Measured humidity in whole percent, null while off or unknown. */
  humidity: number | null;
  /** Auto mode: the mode LED is solid. */
  auto: boolean;
  /**
   * Auto-mode standby: the device stops humidifying once the measured humidity has reached the target, and
   * its mode LED breathes. Derived from the values (the device does not report standby itself).
   */
  standby: boolean;
  /** Blue when humidifying (and on the W400, which only humidifies), green when purifying, white for both. */
  colour: DialColour;
}

export function widgetStateFrom(values: WidgetCapabilityValues): WidgetState {
  const on = values.onoff === true;
  const target = typeof values.target_humidity === 'number' ? Math.round(values.target_humidity * 100) : null;
  const humidity = on && typeof values.measure_humidity === 'number' ? Math.round(values.measure_humidity) : null;
  const fanLevel = typeof values.boneco_fan_level === 'number' ? Math.round(values.boneco_fan_level) : 0;
  const level = on ? Math.max(0, Math.min(WIDGET_FAN_LEVELS, fanLevel)) : 0;
  const auto = on && values.boneco_mode === 'auto';
  const standby = auto && humidity !== null && target !== null && humidity >= target;
  const colour: DialColour = values.boneco_operating_mode === 'purifier' ? 'green'
    : values.boneco_operating_mode === 'hybrid' ? 'white' : 'blue';
  return { on, level, target, humidity, auto, standby, colour };
}
