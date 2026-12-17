import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import fixture from "../Fixtures/appstore-webhooks/app-version-state-updated.json";
import pingFixture from "../Fixtures/appstore-webhooks/ping.json";
import { acceptSocket, appleWebhookRequest, connectRequest, settle, versionStateBody } from "./helpers";

const send = (request: Request) => exports.default.fetch(request);

/** Connects, ready to receive whatever arrives next. */
async function listen() {
  const connection = acceptSocket(await send(connectRequest()));
  await connection.next(); // hello
  return connection;
}

describe("webhooks from Apple", () => {
  it("returns 200 for a valid signature and streams only the needed fields to connected Macs", async () => {
    const { next } = await listen();
    const response = await send(await appleWebhookRequest("1234567890", JSON.stringify(fixture)));

    expect(response.status).toBe(200);
    const [message] = await next();
    expect(message).toEqual({
      type: "event",
      seq: expect.any(Number),
      store: "appStore",
      appID: "1234567890",
      eventID: fixture.data.id,
      eventType: "appStoreVersionAppVersionStateUpdated",
      newValue: "READY_FOR_REVIEW",
      oldValue: "PREPARE_FOR_SUBMISSION",
      occurredAt: "2025-04-16T05:00:52.745Z",
      isPing: false,
    });
  });

  it("does not stream a redelivered event twice", async () => {
    const { next } = await listen();
    const body = versionStateBody("duplicate-event");

    expect((await send(await appleWebhookRequest("111", body))).status).toBe(200);
    expect((await send(await appleWebhookRequest("111", body))).status).toBe(200);
    await send(await appleWebhookRequest("111", versionStateBody("after-duplicate")));

    const messages = (await next(2)) as Array<{ eventID: string }>;
    expect(messages.map((message) => message.eventID)).toEqual(["duplicate-event", "after-duplicate"]);
  });

  // The fixture is the body of a ping App Store Connect actually sent on 2026-12-15. It has no ID or `ping` field, so it is identified by type.
  it("streams a ping with isPing set", async () => {
    const { next } = await listen();

    expect((await send(await appleWebhookRequest("222", JSON.stringify(pingFixture)))).status).toBe(200);
    const [message] = await next();
    expect(message).toMatchObject({
      isPing: true, eventType: "webhookPingCreated", newValue: null, occurredAt: pingFixture.data.attributes.timestamp,
    });
  });

  it("streams every ping, but not its redeliveries", async () => {
    const { next } = await listen();
    const ping = (timestamp: string) => JSON.stringify({ data: { ...pingFixture.data, attributes: { timestamp } } });

    await send(await appleWebhookRequest("223", ping("2026-12-15T05:00:00Z")));
    await send(await appleWebhookRequest("223", ping("2026-12-15T05:00:00Z")));
    await send(await appleWebhookRequest("223", ping("2026-12-15T05:01:00Z")));
    const messages = (await next(2)) as Array<{ occurredAt: string }>;
    expect(messages.map((message) => message.occurredAt)).toEqual(["2026-12-15T05:00:00Z", "2026-12-15T05:01:00Z"]);
  });

  it("drops fields longer than 256 characters and sends null", async () => {
    const { next } = await listen();
    const body = JSON.stringify({ data: { id: "long-field", type: "t".repeat(257), attributes: { newValue: "IN_REVIEW", oldValue: "v".repeat(300) } } });

    await send(await appleWebhookRequest("224", body));
    const [message] = (await next()) as Array<{ eventType: unknown; newValue: unknown; oldValue: unknown }>;
    expect(message).toMatchObject({ eventType: null, newValue: "IN_REVIEW", oldValue: null });
  });

  it("detects duplicates by an ID derived from the body when there is no event ID", async () => {
    const { next } = await listen();
    const body = JSON.stringify({ data: { type: "buildUploadStateUpdated", attributes: { newState: "COMPLETE" } } });

    await send(await appleWebhookRequest("333", body));
    await send(await appleWebhookRequest("333", body));
    await send(await appleWebhookRequest("333", versionStateBody("after-idless")));

    const messages = (await next(2)) as Array<{ eventID: string }>;
    expect(messages[0]?.eventID).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(messages[1]?.eventID).toBe("after-idless");
  });

  it.each([
    ["no signature", { signature: null }],
    ["signed with another secret", { secret: "not the webhook secret" }],
    ["signed with the client token", { secret: "3e86da86d8353beb87caa4a0b6452c59467e9f8172a5f3f3ad98e805c4271070" }],
  ])("returns 401 and streams nothing: %s", async (_label, options) => {
    const { next } = await listen();

    const response = await send(await appleWebhookRequest("444", versionStateBody(`rejected-${_label}`), options));
    expect(response.status).toBe(401);

    await send(await appleWebhookRequest("444", versionStateBody(`accepted-after-${_label}`)));
    const [message] = (await next()) as Array<{ eventID: string }>;
    expect(message?.eventID).toBe(`accepted-after-${_label}`);
  });

  it.each(["abc", "12a", "1".repeat(21), "%2e%2e"])("returns 404 for an invalid app ID: %s", async (appID) => {
    const response = await send(await appleWebhookRequest(appID, versionStateBody(`bad-app-${appID}`)));
    expect(response.status).toBe(404);
  });

  it("returns 405 for methods other than POST", async () => {
    const response = await send(await appleWebhookRequest("555", "", { method: "GET", signature: null }));
    expect(response.status).toBe(405);
  });

  it("returns 413 for a body larger than 64 KiB", async () => {
    const body = JSON.stringify({ data: { id: "big", padding: "x".repeat(70 * 1024) } });
    const response = await send(await appleWebhookRequest("666", body));
    expect(response.status).toBe(413);
  });

  it("returns 413 once more than 64 KiB has been read, even without Content-Length", async () => {
    const chunk = new TextEncoder().encode("x".repeat(16 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 5) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const request = new Request("https://relay.example.workers.dev/v1/appstore/webhooks/668", {
      method: "POST",
      headers: { "x-apple-signature": `hmacsha256=${"0".repeat(64)}` },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(request.headers.get("content-length")).toBeNull();
    expect((await send(request)).status).toBe(413);
  });

  it("returns 401 without reading the body when the signature is malformed", async () => {
    const response = await send(await appleWebhookRequest("669", versionStateBody("malformed"), { signature: "hmacsha256=xyz" }));
    expect(response.status).toBe(401);
  });

  it("returns 400 for a correctly signed body that is not a JSON object", async () => {
    for (const body of ["not json", "[1,2]", "null"]) {
      const response = await send(await appleWebhookRequest("777", body));
      expect(response.status, body).toBe(400);
    }
  });

  it.each([
    ["missing", ""],
    ["shorter than 43 characters", "a".repeat(42)],
  ])("returns 503 while the relay secret is %s", async (_label, secret) => {
    const { default: worker } = await import("../src/index");
    const request = await appleWebhookRequest("888", versionStateBody(`no-secret-${_label}`));
    const response = await worker.fetch(request, { RELAY_HUB: undefined, RELAY_SECRET: secret } as never);
    expect(response.status).toBe(503);
    await settle(0);
  });
});
