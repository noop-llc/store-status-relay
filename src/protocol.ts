/** The protocol between the relay and the Mac app. Must match the Mac side (StoreStatusCore). */
export const PROTOCOL_VERSION = 1;

/** What we extract from a webhook and store. */
export interface RelayEventInput {
  /** Apple's event ID, or one derived from the body's SHA-256 (`sha256:<hex>`) if absent. Used to detect redeliveries. */
  eventID: string;
  appID: string;
  eventType: string | null;
  newValue: string | null;
  oldValue: string | null;
  occurredAt: string | null;
  isPing: boolean;
}

/**
 * Sent right after connecting. If `gap` is true, missed events cannot be replayed, so the Mac rechecks everything.
 * The Mac remembers the epoch and the last seq it received, and passes them as `?after=<seq>&epoch=<epoch>` when it reconnects.
 */
export interface HelloMessage {
  type: "hello";
  version: number;
  epoch: string;
  latestSeq: number;
  gap: boolean;
}

export interface EventMessage extends RelayEventInput {
  type: "event";
  seq: number;
  store: "appStore";
}

export type ServerMessage = HelloMessage | EventMessage;
