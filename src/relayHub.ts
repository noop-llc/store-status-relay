import { DurableObject } from "cloudflare:workers";
import { PROTOCOL_VERSION, type EventMessage, type HelloMessage, type RelayEventInput } from "./protocol";

/** How long and how many events to keep. If the Mac was asleep for longer, older events are not replayed and a gap is reported instead. */
export const RELAY_LIMITS = { retentionDays: 7, maxEvents: 1000, maxConnections: 8 } as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const AFTER_PATTERN = /^[0-9]{1,15}$/;

interface EventRow extends Record<string, SqlStorageValue> {
  seq: number;
  event_id: string;
  app_id: string;
  event_type: string | null;
  new_value: string | null;
  old_value: string | null;
  occurred_at: string | null;
  is_ping: number;
}

/**
 * The relay itself. A single instance numbers the events that arrive by webhook, stores them in SQLite, and streams them to connected Macs.
 * WebSockets use the Hibernation API, so the object does not stay awake while idle.
 */
export class RelayHub extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // AUTOINCREMENT keeps numbers from being reused after pruning (the Mac would skip a reused number as already received).
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      app_id TEXT NOT NULL,
      event_type TEXT,
      new_value TEXT,
      old_value TEXT,
      occurred_at TEXT,
      is_ping INTEGER NOT NULL,
      received_at INTEGER NOT NULL
    )`);
    // pruned_through: the newest number that has been pruned. Replay requests from before it result in a gap.
    // epoch: chosen when this store is created. Recreating the Durable Object restarts numbering at 1,
    // so this tells us which store the Mac's number belongs to.
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value NOT NULL)");
    this.sql.exec("INSERT INTO meta (key, value) VALUES ('epoch', ?) ON CONFLICT(key) DO NOTHING", crypto.randomUUID());
    // Answer the Mac's pings with a pong without waking up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /**
   * Stores an event and streams it. Does nothing if the same event is already stored, in which case seq is null.
   * The receive time is decided in here, because Worker clocks differ between data centers. The parameter exists for tests.
   */
  async record(input: RelayEventInput, receivedAt: number = Date.now()): Promise<{ seq: number | null }> {
    // Check first: with ON CONFLICT DO NOTHING, the AUTOINCREMENT number would advance even when nothing is inserted.
    // Nothing is awaited between the check and the insert, so no other request can interleave.
    if (this.sql.exec("SELECT 1 FROM events WHERE event_id = ?", input.eventID).toArray().length > 0) {
      return { seq: null };
    }
    const inserted = this.sql.exec<{ seq: number }>(
      `INSERT INTO events (event_id, app_id, event_type, new_value, old_value, occurred_at, is_ping, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
      input.eventID, input.appID, input.eventType, input.newValue, input.oldValue, input.occurredAt,
      input.isPing ? 1 : 0, receivedAt,
    ).one();
    // Broadcast before pruning. If pruning failed first, a redelivery from Apple would be dropped as a duplicate and the event would never be sent.
    this.broadcast(JSON.stringify({ ...input, type: "event", seq: inserted.seq, store: "appStore" } satisfies EventMessage));
    this.prune(receivedAt);
    return { seq: inserted.seq };
  }

  /** The Mac's WebSocket. Already authenticated by the Worker in front. */
  async fetch(request: Request): Promise<Response> {
    const params = new URL(request.url).searchParams;
    const afterText = params.get("after");
    if (afterText !== null && !AFTER_PATTERN.test(afterText)) {
      return new Response("after must be a non-negative integer", { status: 400 });
    }
    this.closeOldestConnections();
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ connectionNumber: this.nextConnectionNumber() } satisfies ConnectionAttachment);
    // Nothing is awaited from here until everything is sent, so events arriving meanwhile are neither lost nor duplicated.
    // Prune here as well, so that stale events are not replayed after a long period without webhooks.
    this.prune(Date.now());
    const latestSeq = this.latestSeq();
    const epoch = this.epoch();
    const after = afterText === null ? latestSeq : Number(afterText);
    // Numbers are only comparable within the same epoch. `after` without an epoch is also a gap, since we cannot tell which store it refers to.
    const isSameStore = afterText === null || params.get("epoch") === epoch;
    const gap = !isSameStore || after > latestSeq || after < this.prunedThrough();
    server.send(JSON.stringify({ type: "hello", version: PROTOCOL_VERSION, epoch, latestSeq, gap } satisfies HelloMessage));
    if (!gap) {
      for (const row of this.sql.exec<EventRow>("SELECT * FROM events WHERE seq > ? ORDER BY seq", after)) {
        server.send(JSON.stringify(toMessage(row)));
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(): Promise<void> {
    // The Mac only sends pings, which setWebSocketAutoResponse answers. Ignore anything else.
  }

  // webSocketClose is intentionally omitted. With a compatibility date of 2026-04-07 or later, the runtime replies to close frames.
  // Passing a received code such as 1005 or 1006 straight to close() would throw.

  /** There is usually one Mac. Favor new connections and close the oldest, so half-dead ones left by reconnects do not pile up. */
  private closeOldestConnections(): void {
    // The order of getWebSockets() is unspecified (we have seen newest first), so sort by connection number.
    const sockets = [...this.ctx.getWebSockets()].sort((a, b) => connectionNumber(a) - connectionNumber(b));
    const excess = sockets.length - (RELAY_LIMITS.maxConnections - 1);
    for (const socket of sockets.slice(0, Math.max(0, excess))) {
      try {
        socket.close(1000, "replaced by a newer connection");
      } catch {
        // Already closed.
      }
    }
  }

  private broadcast(message: string): void {
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(message);
      } catch {
        // This connection is closing. Keep sending to the others; the Mac catches up with `after` when it reconnects.
      }
    }
  }

  private latestSeq(): number {
    // sqlite_sequence keeps the last number even after pruning.
    const row = this.sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'events'").toArray()[0];
    return row?.seq ?? 0;
  }

  private prunedThrough(): number {
    const row = this.sql.exec<{ value: number }>("SELECT value FROM meta WHERE key = 'pruned_through'").toArray()[0];
    return row?.value ?? 0;
  }

  /** Sequential connection number. Kept in SQLite so it survives hibernation. */
  private nextConnectionNumber(): number {
    return this.sql.exec<{ value: number }>(
      `INSERT INTO meta (key, value) VALUES ('connection_counter', 1)
       ON CONFLICT(key) DO UPDATE SET value = value + 1 RETURNING value`,
    ).one().value;
  }

  private epoch(): string {
    return this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'epoch'").one().value;
  }

  /** Drops events that are too old or over the limit, and remembers how far it pruned. */
  private prune(now: number): void {
    const cutoff = now - RELAY_LIMITS.retentionDays * DAY_MS;
    const byCount = this.latestSeq() - RELAY_LIMITS.maxEvents;
    const byAge = this.sql
      .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events WHERE received_at < ?", cutoff)
      .toArray()[0]?.seq ?? 0;
    const through = Math.max(byAge, byCount);
    if (through <= this.prunedThrough()) return;
    this.sql.exec("DELETE FROM events WHERE seq <= ?", through);
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES ('pruned_through', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      through,
    );
  }
}

/** Data attached to each connection. Survives hibernation. */
interface ConnectionAttachment {
  connectionNumber: number;
}

function connectionNumber(socket: WebSocket): number {
  const attachment = socket.deserializeAttachment() as Partial<ConnectionAttachment> | null;
  return attachment?.connectionNumber ?? 0;
}

function toMessage(row: EventRow): EventMessage {
  return {
    type: "event",
    seq: row.seq,
    store: "appStore",
    eventID: row.event_id,
    appID: row.app_id,
    eventType: row.event_type,
    newValue: row.new_value,
    oldValue: row.old_value,
    occurredAt: row.occurred_at,
    isPing: row.is_ping === 1,
  };
}
