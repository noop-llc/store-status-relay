import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import applePing from "../Fixtures/appstore-webhooks/ping.json";
import eventFixture from "../Fixtures/relay/messages/event.json";
import pingFixture from "../Fixtures/relay/messages/event-ping.json";
import helloFixture from "../Fixtures/relay/messages/hello.json";
import { acceptSocket, appleWebhookRequest, connectRequest, versionStateBody } from "./helpers";

const send = (request: Request) => exports.default.fetch(request);

/** Names the type of a value, distinguishing null (to compare the fixtures with the actual shape). */
function shape(value: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, item === null ? "null" : typeof item]));
}

// The Mac app's tests (Swift) read Fixtures/relay/messages/. This catches any drift between those fixtures and what the Worker sends.
describe("fixtures of messages sent to the Mac", () => {
  it("hello and event have the same fields and types as the fixtures", async () => {
    const { next } = acceptSocket(await send(connectRequest()));
    const [hello] = (await next()) as [Record<string, unknown>];
    expect(shape(hello)).toEqual(shape(helloFixture));

    await send(await appleWebhookRequest("1234567890", versionStateBody("fixture-shape")));
    const [event] = (await next()) as [Record<string, unknown>];
    expect(shape(event)).toEqual(shape(eventFixture));

    await send(await appleWebhookRequest("1234567890", JSON.stringify(applePing)));
    const [ping] = (await next()) as [Record<string, unknown>];
    expect(shape(ping)).toEqual(shape(pingFixture));
    expect(ping.isPing).toBe(true);
  });
});
