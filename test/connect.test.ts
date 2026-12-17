import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { acceptSocket, appleWebhookRequest, connectRequest, keys, origin, settle, versionStateBody } from "./helpers";

const send = (request: Request) => exports.default.fetch(request);

type Hello = { type: "hello"; version: number; epoch: string; latestSeq: number; gap: boolean };
type Event = { type: "event"; seq: number; eventID: string };

async function connect(query = "") {
  const connection = acceptSocket(await send(connectRequest(query)));
  const [hello] = (await connection.next()) as [Hello];
  return { ...connection, hello };
}

describe("connections from the Mac", () => {
  it("returns 401 when the token is missing or wrong", async () => {
    expect((await send(connectRequest("", null))).status).toBe(401);
    expect((await send(connectRequest("", "0".repeat(64)))).status).toBe(401);
    expect((await send(connectRequest("", keys.webhookSecret))).status).toBe(401);
    const lowercaseScheme = new Request(`${origin}/v1/connect`, {
      headers: { Upgrade: "websocket", Authorization: `bearer ${keys.clientToken}` },
    });
    expect((await send(lowercaseScheme)).status).toBe(101);
  });

  it("returns 426 when the request is not a WebSocket upgrade", async () => {
    expect((await send(connectRequest("", keys.clientToken, false))).status).toBe(426);
  });

  it("sends only hello, without earlier events, when connecting without after", async () => {
    await send(await appleWebhookRequest("100", versionStateBody("before-fresh-connect")));

    const { hello, next } = await connect();
    expect(hello).toEqual({ type: "hello", version: 1, epoch: expect.any(String), latestSeq: expect.any(Number), gap: false });
    expect(hello.latestSeq).toBeGreaterThan(0);

    await send(await appleWebhookRequest("100", versionStateBody("after-fresh-connect")));
    const [event] = (await next()) as [Event];
    expect(event.eventID).toBe("after-fresh-connect");
    expect(event.seq).toBe(hello.latestSeq + 1);
  });

  it("replays events newer than after, oldest first, then streams new ones", async () => {
    const { hello: first, socket } = await connect();
    socket.close(1000, "done");
    await send(await appleWebhookRequest("200", versionStateBody("missed-1")));
    await send(await appleWebhookRequest("200", versionStateBody("missed-2")));

    const { hello, next } = await connect(`?after=${first.latestSeq}&epoch=${first.epoch}`);
    expect(hello.gap).toBe(false);
    expect(hello.latestSeq).toBe(first.latestSeq + 2);
    const backlog = (await next(2)) as Event[];
    expect(backlog.map((event) => event.eventID)).toEqual(["missed-1", "missed-2"]);

    await send(await appleWebhookRequest("200", versionStateBody("live")));
    const [live] = (await next()) as [Event];
    expect(live.eventID).toBe("live");
  });

  it("replays nothing when after is the latest number", async () => {
    const { hello: first } = await connect();
    const { hello, next } = await connect(`?after=${first.latestSeq}&epoch=${first.epoch}`);
    expect(hello).toMatchObject({ gap: false, latestSeq: first.latestSeq });

    await send(await appleWebhookRequest("300", versionStateBody("only-live")));
    const [event] = (await next()) as [Event];
    expect(event.eventID).toBe("only-live");
  });

  it("reports a gap and replays nothing when after is ahead of the relay (e.g. it was redeployed)", async () => {
    const { hello: first } = await connect();
    const { hello, next } = await connect(`?after=${first.latestSeq + 1000}&epoch=${first.epoch}`);
    expect(hello).toMatchObject({ gap: true, latestSeq: first.latestSeq });

    await send(await appleWebhookRequest("400", versionStateBody("after-ahead")));
    const [event] = (await next()) as [Event];
    expect(event.eventID).toBe("after-ahead");
  });

  it("reports a gap and replays nothing when the epoch belongs to another store (the relay was recreated)", async () => {
    const { hello: first } = await connect();
    await send(await appleWebhookRequest("410", versionStateBody("before-other-epoch")));
    const { hello, next } = await connect(`?after=${first.latestSeq}&epoch=another-epoch`);
    expect(hello).toMatchObject({ gap: true, epoch: first.epoch, latestSeq: first.latestSeq + 1 });

    await send(await appleWebhookRequest("410", versionStateBody("after-other-epoch")));
    const [event] = (await next()) as [Event];
    expect(event.eventID).toBe("after-other-epoch");
  });

  it("reports a gap when after is given without an epoch, since the store is unknown", async () => {
    const { hello: first } = await connect();
    const { hello } = await connect(`?after=${first.latestSeq}`);
    expect(hello).toMatchObject({ gap: true });
  });

  it.each(["-1", "1.5", "abc", ""])("returns 400 when after is not a non-negative integer: %s", async (after) => {
    expect((await send(connectRequest(`?after=${after}`))).status).toBe(400);
  });

  it(`closes the oldest connections beyond ${8}`, async () => {
    const oldest = await connect();
    const closed = new Promise<number>((resolve) => oldest.socket.addEventListener("close", (event) => resolve(event.code)));
    const connections = [oldest];
    for (let index = 1; index < 9; index++) connections.push(await connect());
    await expect(closed).resolves.toBe(1000);
    for (const connection of connections.slice(1)) expect(connection.socket.readyState).toBe(WebSocket.OPEN);

    await send(await appleWebhookRequest("510", versionStateBody("after-cap")));
    const [event] = (await connections[8]!.next()) as [Event];
    expect(event.eventID).toBe("after-cap");
    connections.forEach((connection) => connection.socket.close(1000, "done"));
  });

  it("streams to every connected Mac", async () => {
    const a = await connect();
    const b = await connect();
    await send(await appleWebhookRequest("500", versionStateBody("broadcast")));
    const [[eventA], [eventB]] = (await Promise.all([a.next(), b.next()])) as [[Event], [Event]];
    expect(eventA.eventID).toBe("broadcast");
    expect(eventB.eventID).toBe("broadcast");
  });

  it("answers ping with pong", async () => {
    const { socket } = await connect();
    const pong = new Promise<string>((resolve) =>
      socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true }),
    );
    socket.send("ping");
    // acceptSocket tries to parse JSON, so wait for the raw string here.
    await expect(pong).resolves.toBe("pong");
    await settle(0);
  });
});

describe("health check", () => {
  it("returns the relay version when the token matches", async () => {
    const response = await send(new Request(`${origin}/v1/health`, { headers: { Authorization: `Bearer ${keys.clientToken}` } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ relay: "pilotlight-selfhost", version: 1 });
  });

  it("returns 401 without a token", async () => {
    expect((await send(new Request(`${origin}/v1/health`))).status).toBe(401);
  });

  it("returns 404 for unknown paths", async () => {
    expect((await send(new Request(`${origin}/`))).status).toBe(404);
    expect((await send(new Request(`${origin}/v1/appstore/webhooks/`, { method: "POST" }))).status).toBe(404);
  });
});
