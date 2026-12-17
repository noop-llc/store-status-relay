const encoder = new TextEncoder();

/** Prefix of the signature header value sent by Apple. */
const SIGNATURE_PREFIX = "hmacsha256=";
/** Length of an HMAC-SHA256 digest in hex. */
const DIGEST_HEX_LENGTH = 64;
const HEX_PATTERN = /^[0-9a-f]+$/;

/** Purposes of the values derived from the relay secret. The strings must match the Mac side. */
const PURPOSE = { webhook: "apple-webhook", client: "client" } as const;

export interface RelayKeys {
  /** The webhook secret given to App Store Connect. */
  webhookSecret: string;
  /** The token the Mac presents when connecting to the relay. */
  clientToken: string;
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function hmacSHA256Hex(key: string, message: string | Uint8Array): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const data = typeof message === "string" ? encoder.encode(message) : message;
  return toHex(await crypto.subtle.sign("HMAC", cryptoKey, data));
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", data));
}

let cachedKeys: { relaySecret: string; keys: Promise<RelayKeys> } | undefined;

/** Reuses the derived values within an isolate instead of computing two HMACs per request. Derives them again if the secret changes. */
export function cachedRelayKeys(relaySecret: string): Promise<RelayKeys> {
  if (cachedKeys?.relaySecret !== relaySecret) {
    cachedKeys = { relaySecret, keys: deriveRelayKeys(relaySecret) };
  }
  return cachedKeys.keys;
}

/**
 * Derives the webhook secret and the client token from the relay secret, so that users only have to set one value.
 * HMAC is one-way, so the client token cannot be recovered even if the webhook secret given to Apple leaks.
 */
export async function deriveRelayKeys(relaySecret: string): Promise<RelayKeys> {
  const [webhookSecret, clientToken] = await Promise.all([
    hmacSHA256Hex(relaySecret, PURPOSE.webhook),
    hmacSHA256Hex(relaySecret, PURPOSE.client),
  ]);
  return { webhookSecret, clientToken };
}

/** Compares in constant time, regardless of content, when the lengths match. */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  if (left.byteLength !== right.byteLength) return false;
  return crypto.subtle.timingSafeEqual(left, right);
}

function signatureDigest(header: string | null): string | null {
  if (header === null || !header.startsWith(SIGNATURE_PREFIX)) return null;
  const digest = header.slice(SIGNATURE_PREFIX.length).toLowerCase();
  return digest.length === DIGEST_HEX_LENGTH && HEX_PATTERN.test(digest) ? digest : null;
}

/** Whether the signature header is well formed. Used to reject malformed requests cheaply, before reading the body. */
export function isWellFormedAppleSignature(header: string | null): boolean {
  return signatureDigest(header) !== null;
}

/** Whether `x-apple-signature: hmacsha256=<hex>` matches the body and the secret. */
export async function verifyAppleSignature(body: Uint8Array, header: string | null, secret: string): Promise<boolean> {
  const digest = signatureDigest(header);
  if (digest === null) return false;
  return timingSafeEqualStrings(digest, await hmacSHA256Hex(secret, body));
}
