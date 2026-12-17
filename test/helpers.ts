import derivation from "../Fixtures/relay/derivation.json";
import { hmacSHA256Hex } from "../src/signature";

export const keys = {
  relaySecret: derivation.relaySecret,
  webhookSecret: derivation.webhookSecret,
  clientToken: derivation.clientToken,
};

export const origin = "https://relay.example.workers.dev";

/** A webhook request signed the way Apple does it. */
export async function appleWebhookRequest(
  appID: string,
  body: string,
  options: { secret?: string; signature?: string | null; method?: string } = {},
): Promise<Request> {
  const signature =
    options.signature === undefined
      ? `hmacsha256=${await hmacSHA256Hex(options.secret ?? keys.webhookSecret, body)}`
      : options.signature;
  const headers = new Headers({ "content-type": "application/json" });
  if (signature !== null) headers.set("x-apple-signature", signature);
  return new Request(`${origin}/v1/appstore/webhooks/${appID}`, {
    method: options.method ?? "POST",
    headers,
    body: (options.method ?? "POST") === "POST" ? body : undefined,
  });
}

/** The body of a review state change webhook. Distinct for each event ID. */
export function versionStateBody(eventID: string, newValue = "WAITING_FOR_REVIEW", oldValue = "READY_FOR_REVIEW"): string {
  return JSON.stringify({
    data: {
      type: "appStoreVersionAppVersionStateUpdated",
      id: eventID,
      version: 1,
      attributes: { newValue, oldValue, timestamp: "2026-12-11T05:00:52.745Z" },
      relationships: { instance: { data: { type: "appStoreVersions", id: "ad7e3c1b" } } },
    },
  });
}

export function connectRequest(query = "", token: string | null = keys.clientToken, upgrade = true): Request {
  const headers = new Headers();
  if (upgrade) headers.set("Upgrade", "websocket");
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  return new Request(`${origin}/v1/connect${query}`, { headers });
}

/** Accepts the WebSocket and collects incoming messages in order, parsed as JSON. */
export function acceptSocket(response: Response): { socket: WebSocket; next: (count?: number) => Promise<unknown[]> } {
  const socket = response.webSocket;
  if (!socket) throw new Error(`No WebSocket was returned (${response.status})`);
  const received: unknown[] = [];
  const waiters: Array<() => void> = [];
  socket.addEventListener("message", (event) => {
    const text = String(event.data);
    // The pong reply to a ping is not JSON, so keep it as a string.
    try {
      received.push(JSON.parse(text));
    } catch {
      received.push(text);
    }
    waiters.splice(0).forEach((wake) => wake());
  });
  socket.accept();
  let consumed = 0;
  const next = async (count = 1): Promise<unknown[]> => {
    const deadline = Date.now() + 2000;
    while (received.length < consumed + count) {
      if (Date.now() > deadline) throw new Error(`Expected ${count} message(s) but received ${received.length - consumed}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
    const slice = received.slice(consumed, consumed + count);
    consumed += count;
    return slice;
  };
  return { socket, next };
}

/** Waits briefly, to check that nothing else arrives. */
export function settle(ms = 100): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
