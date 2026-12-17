import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { RelayEventInput } from "../src/protocol";
import { RELAY_LIMITS } from "../src/relayHub";
import { acceptSocket } from "./helpers";

const DAY = 24 * 60 * 60 * 1000;
// Connecting prunes by the real clock, so start from now.
const start = Date.now();

function input(eventID: string): RelayEventInput {
  return {
    eventID,
    appID: "1",
    eventType: "appStoreVersionAppVersionStateUpdated",
    newValue: "IN_REVIEW",
    oldValue: "WAITING_FOR_REVIEW",
    occurredAt: "2026-12-11T00:00:00Z",
    isPing: false,
  };
}

/** Uses a separate Durable Object per test, so stored events do not mix. */
function hub() {
  return env.RELAY_HUB.getByName(crypto.randomUUID());
}

type Hello = { epoch: string; latestSeq: number; gap: boolean };

async function open(stub: ReturnType<typeof hub>, query: string) {
  const connection = acceptSocket(await stub.fetch(`https://hub/connect${query}`, { headers: { Upgrade: "websocket" } }));
  const [hello] = (await connection.next()) as [Hello];
  return { ...connection, hello };
}

/** Looks up the store's epoch, then connects with after. */
async function connect(stub: ReturnType<typeof hub>, after: number) {
  const { hello, socket } = await open(stub, "");
  socket.close(1000, "done");
  return open(stub, `?after=${after}&epoch=${hello.epoch}`);
}

describe("RelayHub", () => {
  it("numbers events from 1 and does not number duplicates", async () => {
    const stub = hub();
    expect(await stub.record(input("a"), start)).toEqual({ seq: 1 });
    expect(await stub.record(input("b"), start)).toEqual({ seq: 2 });
    expect(await stub.record(input("a"), start)).toEqual({ seq: null });
    expect(await stub.record(input("c"), start)).toEqual({ seq: 3 });
  });

  it("reports latestSeq 0 when nothing is stored", async () => {
    const { hello } = await connect(hub(), 0);
    expect(hello).toEqual({ type: "hello", version: 1, epoch: expect.any(String), latestSeq: 0, gap: false });
  });

  it(`prunes events older than ${RELAY_LIMITS.retentionDays} days and reports a gap when after falls in the pruned range`, async () => {
    const stub = hub();
    await stub.record(input("old-1"), start);
    await stub.record(input("old-2"), start + DAY);
    await stub.record(input("new"), start + RELAY_LIMITS.retentionDays * DAY + 1);

    const fromStart = await connect(stub, 0);
    expect(fromStart.hello).toMatchObject({ gap: true, latestSeq: 3 });

    const fromKept = await connect(stub, 1);
    expect(fromKept.hello).toMatchObject({ gap: false, latestSeq: 3 });
    const backlog = (await fromKept.next(2)) as Array<{ eventID: string }>;
    expect(backlog.map((event) => event.eventID)).toEqual(["old-2", "new"]);
  });

  it("replays without a gap when after is the newest pruned number", async () => {
    const stub = hub();
    await stub.record(input("dropped"), start);
    await stub.record(input("kept"), start + RELAY_LIMITS.retentionDays * DAY + 1);

    const connection = await connect(stub, 1);
    expect(connection.hello).toMatchObject({ gap: false, latestSeq: 2 });
    const [event] = (await connection.next()) as Array<{ eventID: string }>;
    expect(event?.eventID).toBe("kept");
  });

  it("prunes old events on connect even when no webhook arrives", async () => {
    const stub = hub();
    await stub.record(input("stale"), start - RELAY_LIMITS.retentionDays * DAY - 1);
    expect((await connect(stub, 0)).hello).toMatchObject({ gap: true, latestSeq: 1 });
  });

  it("uses a different epoch per Durable Object and keeps it stable within one", async () => {
    const a = hub();
    const first = await open(a, "");
    const second = await open(a, "");
    const other = await open(hub(), "");
    expect(second.hello.epoch).toBe(first.hello.epoch);
    expect(other.hello.epoch).not.toBe(first.hello.epoch);
  });

  it(`prunes the oldest events beyond ${RELAY_LIMITS.maxEvents}`, async () => {
    const stub = hub();
    for (let index = 1; index <= RELAY_LIMITS.maxEvents + 2; index++) {
      await stub.record(input(`event-${index}`), start);
    }

    expect((await connect(stub, 1)).hello).toMatchObject({ gap: true });
    const fromKept = await connect(stub, 2);
    expect(fromKept.hello).toMatchObject({ gap: false, latestSeq: RELAY_LIMITS.maxEvents + 2 });
    const [first] = (await fromKept.next()) as Array<{ eventID: string }>;
    expect(first?.eventID).toBe("event-3");
  });

  it("does not reuse numbers after pruning", async () => {
    const stub = hub();
    await stub.record(input("x"), start);
    await stub.record(input("y"), start + RELAY_LIMITS.retentionDays * DAY * 2);
    expect(await stub.record(input("z"), start + RELAY_LIMITS.retentionDays * DAY * 4)).toEqual({ seq: 3 });
  });

  it("numbers a pruned event as new when it arrives again", async () => {
    const stub = hub();
    await stub.record(input("again"), start);
    await stub.record(input("other"), start + RELAY_LIMITS.retentionDays * DAY * 2);
    expect(await stub.record(input("again"), start + RELAY_LIMITS.retentionDays * DAY * 2)).toEqual({ seq: 3 });
  });
});
