import type { RelayEventInput } from "./protocol";
import { sha256Hex } from "./signature";

/** Maximum body size. Apple's payloads are a few hundred bytes, so anything larger is rejected unread. */
export const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;

const decoder = new TextDecoder();

type JSONObject = Record<string, unknown>;

function isObject(value: unknown): value is JSONObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Maximum length of a single field. State names and the like are short, so longer values are dropped to bound what we store and send. */
export const MAX_FIELD_LENGTH = 256;

/** The `type` of a test notification (ping). Undocumented; confirmed from a payload App Store Connect actually sent (2026-12-15). */
const PING_EVENT_TYPE = "webhookPingCreated";

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length <= MAX_FIELD_LENGTH ? value : null;
}

/**
 * Extracts only the fields forwarded to the Mac from a body whose signature has been verified. Returns null unless it is a JSON object.
 * Missing or unexpected fields become null, so events whose shape Apple does not document (such as build uploads) are still accepted.
 */
export async function parseAppleWebhook(body: Uint8Array, appID: string): Promise<RelayEventInput | null> {
  let payload: unknown;
  try {
    payload = JSON.parse(decoder.decode(body));
  } catch {
    return null;
  }
  if (!isObject(payload)) return null;
  const data = isObject(payload.data) ? payload.data : {};
  const attributes = isObject(data.attributes) ? data.attributes : {};
  const eventType = stringOrNull(data.type);
  return {
    // Pings carry no ID. The body contains the time it was sent, so its hash differs per ping but stays the same on redelivery.
    eventID: stringOrNull(data.id) ?? `sha256:${await sha256Hex(body)}`,
    appID,
    eventType,
    newValue: stringOrNull(attributes.newValue),
    oldValue: stringOrNull(attributes.oldValue),
    occurredAt: stringOrNull(attributes.timestamp),
    isPing: eventType === PING_EVENT_TYPE,
  };
}

/** Reads the body up to the limit, or returns null if it is exceeded. Goes by the bytes actually read rather than trusting Content-Length. */
export async function readBodyWithLimit(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
