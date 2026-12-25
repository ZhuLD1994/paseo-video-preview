const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Pure JS Uint8Array -> base64 encoder compatible with Hermes, iOS, Android, and Web
 * without relying on Node Buffer or DOM btoa.
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  const parts: string[] = [];
  let i = 0;
  while (i < len) {
    const a = bytes[i++];
    const hasB = i < len;
    const b = hasB ? bytes[i++] : 0;
    const hasC = i < len;
    const c = hasC ? bytes[i++] : 0;

    const triple = (a << 16) | (b << 8) | c;
    parts.push(
      B64_CHARS[(triple >> 18) & 0x3f] +
        B64_CHARS[(triple >> 12) & 0x3f] +
        (hasB ? B64_CHARS[(triple >> 6) & 0x3f] : "=") +
        (hasC ? B64_CHARS[triple & 0x3f] : "="),
    );
  }
  return parts.join("");
}
