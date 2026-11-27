/** App setting with the key of every BONECO device this app ever received one from, by peripheral id. */
export const KNOWN_KEYS_SETTING = 'deviceKeys';

/** Key length in hexadecimal characters (16 bytes). */
const KEY_HEX_LENGTH = 32;
/** Characters of a key shown in logs; enough to see whether a key changed, useless to log in with. */
const VISIBLE_KEY_CHARACTERS = 4;

/** "61ef63f7…" -> "61ef****************************" */
export function maskKey(keyHex: string): string {
  return keyHex.slice(0, VISIBLE_KEY_CHARACTERS) + '*'.repeat(Math.max(0, keyHex.length - VISIBLE_KEY_CHARACTERS));
}

/**
 * Hex of a login message for the log, with the device key masked: the key message is
 * 06 00 00 <16-byte key> 00 (pyboneco auth.py), other messages contain no key.
 */
export function loginMessageForLog(messageHex: string): string {
  if (!messageHex.startsWith('060000') || messageHex.length < 6 + KEY_HEX_LENGTH) return messageHex;
  const keyHex = messageHex.slice(6, 6 + KEY_HEX_LENGTH);
  return messageHex.slice(0, 6) + maskKey(keyHex) + messageHex.slice(6 + KEY_HEX_LENGTH);
}
