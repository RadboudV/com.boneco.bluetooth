# BONECO W400 for Homey (nl.boneco.test)

Homey Pro app that controls a **BONECO W400 air washer (non-SMART edition)** over Bluetooth Low Energy.
The W400 SMART (WiFi/Tuya) uses a different protocol and is not supported by this app.

## What it does

| Capability | Source |
|---|---|
| On/off | device state byte 1, bit 3 |
| Target humidity (30–70 %) | device state byte 2 |
| Mode: Normal / Auto / Sleep / Baby | device state byte 0, bits 2–3 |
| Fan level 1–6 (switches to Normal mode) | device state byte 0, bits 4–6 |
| Child lock (`locked`) | device state byte 1, bit 2 |
| Humidity, temperature | device info bytes 3 and 2 |
| Water tank empty | device info byte 1, bit 3 |
| Cleaning needed / replace Ionic Silver Stick | device state byte 3, bits 6 and 5 |
| Days until cleaning | cleaning reminder date, bytes 12–15 |

Flow cards: triggers for water tank empty/refilled, cleaning due, target humidity changed and mode changed;
conditions for water tank empty and mode; actions to set target humidity, mode and fan level, and to reset
the cleaning (14 days) and ISS (1 year) reminders. On/off and child lock use Homey's standard cards.

## How it talks to the W400

Each poll (default every 60 s) and each change does: scan, connect, authenticate, read/write, disconnect.
The W400 accepts one Bluetooth connection at a time, so between polls the BONECO phone app still works.

Authentication is BONECO's AES-128 challenge/response:

1. The W400 sends a 20-byte nonce on characteristic `fdce2347`.
2. With a stored key, Homey answers `03 01 <AES(key, nonce[2..16] + 01)> 00 00`; the W400 replies `04 01 02`.
3. When pairing (no key yet), Homey answers with the fixed level-0 key, the user presses the power button,
   the W400 confirms on `fdce2348`, and after a `05 00…` request it sends its 16-byte key (`06 00 00 <key>`).

The key is stored in the device store, so pairing is needed only once.

## Pairing

1. Close the BONECO app on your phone.
2. Add device → BONECO W400 → the app scans for BONECO devices.
3. Hold the W400 power button for at least 7 s until the LED flashes blue (pairing mode).
4. Select the W400 and tap **Pair**; press the power button once when asked.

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
