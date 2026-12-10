/** Text from the model or a shopper is cleaned before it is searched for, stored or echoed back. */

// C0/C1 control characters, zero-width and bidi-override characters.
const INVISIBLE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** Removes invisible characters and outer space. */
export function cleanText(text: string): string {
  return text.replace(INVISIBLE, '').trim();
}
