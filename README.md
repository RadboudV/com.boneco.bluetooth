# BONECO W400 for Homey (nl.boneco.test)

Homey Pro app that controls a **BONECO W400 air washer (non-SMART edition)** over Bluetooth Low Energy.
The W400 SMART (WiFi/Tuya) uses a different protocol and is not supported by this app.

## What it does

| Capability | Source |
|---|---|
| On/off | device state byte 1, bit 3 |
| Target humidity (30–70 %, Homey's `target_humidity`, stored as 0.30–0.70) | device state byte 2 |
| Mode: Normal / Auto / Sleep / Baby | device state byte 0, bits 2–3 |
| Fan level 1–6 (switches to Normal mode) | device state byte 0, bits 4–6 |
| Child lock (`locked`) | device state byte 1, bit 2 |
| Humidity setpoint (read-only, shows 60 % where Homey shows `target_humidity` as 0.6 %) | device state byte 2 |
| Humidity, temperature (whole % and °C: one byte each in the W400 data) | device info bytes 3 and 2 |
| Bluetooth signal (`measure_signal_strength`, dBm; roughly: above −70 good, −70 to −85 fair, below −85 weak) | RSSI from a 3 s scan, at most every 5 min while not connected. While connected the last scanned value stays: Homey has no RSSI for an open connection, and the W400's own report (fdce2348 byte 0) is always −127 |
| Bluetooth model number (settings) | Device Information Service 0x180A (2A29/2A24) |
| Water tank empty | device info byte 1, bit 3 |
| Cleaning needed / replace Ionic Silver Stick | device state byte 3, bits 6 and 5 |
| Days until cleaning | cleaning reminder date, bytes 12–15 |

After switching on, or changing the mode or fan level, the app reads the state every second until the
fan level is stable, because the W400 ramps the fan up step by step.

Flow cards: triggers for water tank empty/refilled, cleaning due, target humidity changed and mode changed;
conditions for water tank empty and mode; actions to set mode and fan level, and to reset the cleaning
(14 days) and ISS (1 year) reminders. On/off, target humidity and child lock use Homey's standard cards.

## How it talks to the W400

With **Stay connected** (device setting, on by default) the connection stays open all the time and is
re-opened 2 s after the W400 drops it; polls can then be as short as 10 s, but the BONECO phone app cannot
connect. Without it:

Each poll (default every 60 s) and each change runs on an authenticated connection. The connection stays
open for 15 s after the last operation, so a burst of changes needs only one connect + login, and then
disconnects: the W400 accepts one Bluetooth connection at a time, so between polls the BONECO phone app
still works. Every Bluetooth step has its own timeout, a connection that gets no login nonce is retried
once, and a change that takes longer than 7 s continues in the background (Homey's own limit is 10 s).

The W400 drops a connection that has not started the login within about 5 s, while a full service discovery
takes Homey 3.7–6 s, even for a single service. The app therefore discovers only the login service first,
logs in, and discovers the data service (and, once, the Device Information Service) afterwards; it tries
up to 3 connections per operation. Characteristics cannot be reused across connections on Homey.
**Stay connected** avoids the race entirely after the first successful login.

Authentication is BONECO's AES-128 challenge/response:

1. The W400 sends a 20-byte nonce on characteristic `fdce2347`.
2. With a stored key, Homey answers `03 01 <AES(key, nonce[2..16] + 01)> 00 00`; the W400 replies `04 01 02`.
3. When pairing (no key yet), Homey answers with the fixed level-0 key, the user presses the power button,
   the W400 confirms on `fdce2348`, and after a `05 00…` request it sends its 16-byte key (`06 00 00 <key>`).

The key is stored in the device store, so pairing is needed only once.

## Pairing

1. Close the BONECO app on your phone and keep the W400 close to Homey.
2. Add device → BONECO W400 → select the W400 and tap **Pair**.
3. When asked, hold the power button for at least 7 s until the LED flashes blue (pairing mode).
4. When asked, press the power button once to confirm.

The app retries up to three times and tells you when to repeat a step.

If the key stops working (for example after a factory reset), use **Repair** on the device.

## Development

```bash
npm install
npm test            # protocol unit tests + simulated W400 pairing/login
homey app run       # builds TypeScript and regenerates app.json from .homeycompose
```

`app.json` is generated from `.homeycompose/`; edit the compose files, not app.json.
Bump the version in `.homeycompose/app.json`, `app.json` and `package.json` together.

Enable **Log raw Bluetooth data** in the device settings to log the raw state/info bytes on every poll.

## Credits

The protocol is ported from [pyboneco](https://github.com/DeKaN/pyboneco) and
[ha-boneco](https://github.com/DeKaN/ha-boneco) by DeKaN (MIT licence).
