# BONECO Bluetooth for Homey (com.boneco.bluetooth)

Homey Pro app that controls **BONECO devices (non-SMART editions)** over Bluetooth Low Energy.
The BONECO SMART (WiFi/Tuya) uses a different protocol and is not supported by this app.

## Drivers

| Driver | Models | Status |
|---|---|---|
| `w400` — W400 air washer | W400, W400 CN | tested |
| `climate` — H300 / H320 / H400 hybrid | H300, H320, H400 | untested, protocol from pyboneco |
| `h700` — H700 hybrid | H700, H700 US | untested, protocol from pyboneco |
| `fan` — F225 / F235 | F225, F235 | **experimental** |

The device-type number each model reports (byte 0 of the device info) is in `lib/models.ts`.

**Internal-only models.** pyboneco's model list, which `lib/models.ts` follows, also has an H500 (device type 3,
shared with the H400), an H600 (type 6) and an X500 fan (type 5). It looks taken from the BONECO app's own
table, but none of the three is on BONECO's manual download page or otherwise documented (pyboneco itself notes
it cannot find the X500), so they are not named anywhere users see: not in driver names, flow hints or the
store text, and a type-3 device is named "H400". They stay in the list (marked `internal`), so a device that
does report type 5 or 6 is still recognised and named by what it reports, and the advertised name still tells
an H500 from an H400 for power data.

The pairing list of each driver shows the devices whose Bluetooth name matches one of its models (and devices
with an unknown name); after pairing the device type is checked and a model of another driver is refused
with the driver to use instead. The device name is `BONECO <model>`, followed by the name stored in the device
when that is more than the model, and a number when another device already has that name.

**Several devices**, also of the same model, are supported: each has its own key, connection and settings.
Scans and the connect + login phase are serialised app-wide, so two devices never scan at the same time and
a login is not slowed down by another device's scan. Each device with **Stay connected** keeps a Bluetooth
connection open; Homey has a limited number of simultaneous BLE connections, so with many devices consider
switching it off for some of them.

### Differences per family (pyboneco)

- **H300, H320, H400**: operating mode Humidify / Purify / Humidify + purify (byte 0 bits 0–1). In Purify only
  Normal mode is offered; switching to Purify sets Normal. Filter reminder (bytes 4–7, 1 year) and
  filter alarm (byte 3 bit 4). The H300, H320 and H400 also get approximated power (`measure_power`, added
  once the device has reported its model), levels 2–5 estimated the same way as the H700:
  - H300: standby 0.04 W, level 1 4.2 W, level 6 11.6 W (manual); levels 2–5 5.1 / 6.3 / 7.7 / 9.5 W.
  - H400: the manual gives only 4.2–11.6 W, the H300's figures, so it uses the H300's values, standby included.
    The H400 shares its device type with the internal-only H500, so the H400 is recognised by its advertised
    name, stored when it is added; an H400 added before this version gets power after it is added again.
  - H320: standby 0.5 W, level 1 5.0 W, level 6 11.0 W (manual); levels 2–5 5.9 / 6.9 / 8.0 / 9.4 W.
- **H700**: as above, all modes in every operating mode, plus air quality level 1–5 (device info bytes 4–5,
  pyboneco thresholds), VOC (bytes 6–7, 65535 = none), front cover and change-water alarms. Its reminders are
  operating-time counters in minutes; days left = period − counter, and a reset writes `FF FF FF FF` as
  pyboneco does. Other writes send the counters back unchanged. Approximated power (`measure_power`, as on
  the W400): the manual gives standby < 0.5 W, level 1 2.6 W and level 6 26.5 W; levels 2–5 are estimated at
  4.1 / 6.6 / 10.5 / 16.7 W (a constant factor per level, the curve that fits the W400's label), standby as
  0.5 W.
- **Fans**: byte 0 is the speed 1–32; no humidity, modes or water tank. The temperature is added when the fan
  reports one.
- All: minimum and maximum LED brightness (state bytes 18–19, 0–100 %) as device settings, written when
  changed and read back on every poll; fan error alarm (device info byte 1 bit 6).

## What it does

The table below is the W400; the shared device logic is in `lib/boneco-device.ts` and `lib/boneco-driver.ts`,
the model list in `lib/models.ts`. The pair and repair views are identical copies in each driver folder.

| Capability | Source |
|---|---|
| On/off | device state byte 1, bit 3 |
| Target humidity (30–70 %, Homey's `target_humidity`, stored as 0.30–0.70) | device state byte 2 |
| Mode: Normal / Auto / Sleep / Baby | device state byte 0, bits 2–3 |
| Fan level 1–6 (switches to Normal mode) | device state byte 0, bits 4–6 |
| Child lock (`locked`) | device state byte 1, bit 2 |
| Humidity setpoint (read-only, shows 60 % where Homey shows `target_humidity` as 0.6 %) | device state byte 2 |
| Humidity, temperature (whole % and °C: one byte each in the W400 data) | device info bytes 3 and 2 |
| Bluetooth model number (settings) | Device Information Service 0x180A (2A29/2A24) |
| Water tank empty | device info byte 1, bit 3 |
| Cleaning needed / replace Ionic Silver Stick | device state byte 3, bits 6 and 5 |
| Days until cleaning | cleaning reminder date, bytes 12–15 |
| Power (`measure_power`, approximated, hidden on the device screen; used by Homey Energy) | type label: standby 0.6 W when off, 2.7 / 3.4 / 4.6 / 6.2 / 8.6 / 11.5 W at fan level 1–6 |

After switching on, or changing the mode or fan level, the app reads the state every second until the
fan level is stable, because the W400 ramps the fan up step by step.

### W400 behaviour

Observed on the W400, worth knowing when reading its values:

- **Auto mode standby:** in Auto mode, when the measured humidity is already above the target, the W400
  stops humidifying and goes into a standby (the LED blinks slowly). It still reports its values over
  Bluetooth, but the fan is idle until the humidity drops below the target again.
- **Slow sensor updates in standby:** while in that Auto-mode standby, the W400 refreshes its own readings
  slowly — temperature about once every 5 minutes and humidity about once every 10 minutes. Polling more
  often than that does not give fresher numbers then; the same value is returned until the device updates it.
  While it is humidifying, the readings follow normally.
- **Off = not measuring:** while the device is off it stops measuring and reports a stale value (seen as a
  static 25 °C / 45 %), so the app shows temperature and humidity as unknown when the device is off.

Flow cards (app level, `.homeycompose/flow/`, each with a device filter for the drivers it applies to):
triggers for water tank empty/refilled, cleaning due, filter due, target humidity changed, mode changed and
operating mode changed; conditions for water tank empty, mode and operating mode; actions to set mode,
operating mode, fan level (1–6) or fan speed (fans, 1–32), and to reset the cleaning (14 days), ISS (1 year)
and filter (1 year) reminders. On/off, target humidity and child lock use Homey's standard cards.

### Dashboard widget

**BONECO humidifier** (`widgets/humidifier/`) shows one W400, H300, H320, H400 or H700 on a Homey dashboard
(Homey Pro, Homey 12.3 or newer; widgets don't run on Homey Cloud). It is display only for now:

- On the left, the device's own dial: one segment per fan level (1–6), lit in sequence as the level changes,
  and the mode LED above it: an outline in Normal, Sleep and Baby, solid in Auto, slowly breathing in Auto
  standby. Standby is derived (Auto mode with the measured humidity at or above the target), since the device
  does not report it. The dial's colour follows the operating mode, as on the device: blue for humidify (and on
  the W400), green for purify, white for humidify + purify. On a light dashboard white is drawn in a dark
  frame so it stays visible.
- On the right, the device name, the measured humidity in large figures and the target humidity below it,
  with Off, Auto or Standby after it. While the device is off the humidity shows as unknown.

Choose the device in the widget's settings (the list shows this app's humidifiers by name). The widget updates
when the app reports a change and refreshes every 30 s as a fallback. The fans have no humidity and are not
offered.

## How it talks to the W400

With **Stay connected** (device setting, on by default) the connection stays open all the time and is
re-opened 2 s after the W400 drops it; polls can then be as short as 10 s, but the BONECO phone app cannot
connect. Without it:

Each poll (default every 60 s) and each change runs on an authenticated connection. The connection stays
open for 15 s after the last operation, so a burst of changes needs only one connect + login, and then
disconnects: the W400 accepts one Bluetooth connection at a time, so between polls the BONECO phone app
still works. Every Bluetooth step has its own timeout, a failed connection is retried (up to 6 connections
per operation, see [Connectivity and timing](#connectivity-and-timing)), and a change that takes longer than
7 s continues in the background (Homey's own limit is 10 s). Characteristics cannot be reused across
connections on Homey, so each connection discovers them again.

Authentication is BONECO's AES-128 challenge/response:

1. The W400 sends a 20-byte nonce on characteristic `fdce2347`.
2. With a stored key, Homey answers `03 01 <AES(key, nonce[2..16] + 01)> 00 00`; the W400 replies `04 01 02`.
   A refusal is `04 00 <code>`: `01` is the generic refusal, which is retried once on a new connection because
   it also appears as a one-off glitch with the right key; `0c` means the key is wrong (for example a key from
   before a reset) and is not retried.
3. When pairing (no key yet), Homey answers with the fixed level-0 key, the user presses the power button,
   the W400 confirms on `fdce2348`, and after a `05 00…` request it sends its 16-byte key (`06 00 00 <key>`).

The key is stored in the device store and in the app setting `deviceKeys` (by peripheral id), so a device
can be added again without pairing mode. The W400 keeps the same key until it is reset (hold the power button
10 s, LED red); then it hands out a new one. Logs show only the first 4 characters of a key (`61ef****…`).

### Connectivity and timing

Bluetooth to the W400 is not always reliable, and most of the trouble is timing. The W400 drops a connection
that has not begun the login within roughly 5 seconds, but Homey's Bluetooth stack can take 3.7–6 seconds
just to discover the services on a connection, so a connect sometimes misses the window and the W400 hangs
up before the login starts. The app works around it by discovering only the login service first and
logging in before anything else, by failing a slow service lookup fast and retrying up to six connections
per operation, and — most effective — by keeping the connection open with **Stay connected**, which avoids
the race after the first successful login.

Even so, you may occasionally see the device go briefly unavailable, a "Peripheral Not Found" message, or an
`ATT error 0x0e`; these normally clear by themselves within a poll or two. What helps in practice:

- Keep **Stay connected** on (the default) and the W400 within good Bluetooth range of Homey — the closer
  the better, since range and interference widen the timing margins.
- Keep Homey's firmware up to date; the BLE reliability has changed between versions.
- If a search reports `0 Bluetooth device(s)` for a long time, Homey's own Bluetooth has stalled rather than
  the W400 being absent — restart Homey (Settings → General → Restart). Unplugging the W400 for 10 seconds
  resets its Bluetooth too.
- Remember that the W400 accepts only one Bluetooth connection at a time: if the BONECO phone app (or another
  controller) is connected, Homey cannot connect until it lets go.

The "Last error" device setting keeps the most recent failure and the connection events around it, which is
the quickest way to see what a given failure was.

## Pairing

1. Close the BONECO app on your phone and keep the device close to Homey.
2. Add device → BONECO (non-SMART) → choose the driver for your model → select the device and tap **Pair**.
3. If Homey has a key for this device (an earlier pairing, a deleted device, or a pairing that received the key
   but failed afterwards), it logs in with that key: no pairing mode or button press needed.
4. Otherwise, or when that key is refused (after a reset the device has a new key): hold the power button until the LED flashes blue (about 7 s; not 10 s,
   that resets the device), release it, and press the power button once when asked.

**The first pairing is often fiddly and usually takes several attempts — this is not a defect in the app.**
For the same timing reasons described under [Connectivity and timing](#connectivity-and-timing), the W400
frequently refuses the very first pairing request (the login does not complete inside its short window), so
expect to repeat the procedure a few times before it succeeds. It is the W400 and Homey's Bluetooth timing,
not the app, that make this hard. Once a pairing has succeeded once, the app stores the device's key and adds
it again without pairing mode, so this struggle is a one-time thing per device (until the device is reset).

The W400 stays in pairing mode only about 30–35 seconds after the LED starts flashing blue, then it switches
off. So hold the button only when Homey prompts for it (it first tries any saved key). If pairing mode is not
seen within about half a minute, the app stops and shows **Try again** instead of retrying on its own: hold
the power button until the LED flashes blue again, then tap **Try again**. The saved key is tried only once
per pairing dialog, so a retry goes straight to the button prompt, and a key the device answers with "wrong
key" is dropped at once.

When the device refuses the pairing request, unplug it for 10 seconds and try again; holding the button again
while the LED still flashes blue does not help. Pairing that receives the key but fails in the last step falls
back to a normal login with that key. Note: `homey app run` uninstalls the app on exit, which also clears the
saved keys; use `homey app install` to keep them.

## Development

```bash
npm install
npm test            # protocol unit tests + simulated W400 pairing/login
homey app run       # builds TypeScript and regenerates app.json from .homeycompose
```

`app.json` is generated from `.homeycompose/`; edit the compose files, not app.json. It stays in git:
the Homey CLI refuses to build without an existing `app.json` (it only regenerates it). Before pulling,
discard your locally regenerated copy with `git restore app.json` to avoid conflicts.
Bump the version in `.homeycompose/app.json`, `app.json`, `package.json` and `package-lock.json` together,
and add an entry for the new version to `.homeychangelog.json` (a short, user-facing note in `en` and `nl`).

Enable **Log raw Bluetooth data** in the device settings to log the raw state/info bytes on every poll.

## Credits

The protocol is ported from [pyboneco](https://github.com/DeKaN/pyboneco) and
[ha-boneco](https://github.com/DeKaN/ha-boneco) by DeKaN (MIT licence).
