import { describe, expect, it } from "vitest";
import example from "../Fixtures/appstore-webhooks/signature-example.json";
import { deriveRelayKeys, hmacSHA256Hex, verifyAppleSignature } from "../src/signature";
import { keys } from "./helpers";

const encode = (text: string) => new TextEncoder().encode(text);

describe("signatures", () => {
  it("returns the same HMAC-SHA256 as the example in Apple's documentation", async () => {
    expect(`hmacsha256=${await hmacSHA256Hex(example.secret, example.body)}`).toBe(example.signature);
  });

  it("derives the same webhook secret and client token as the Mac app", async () => {
    expect(await deriveRelayKeys(keys.relaySecret)).toEqual({
      webhookSecret: keys.webhookSecret,
      clientToken: keys.clientToken,
    });
  });

  it("accepts the signature from the documentation example", async () => {
    expect(await verifyAppleSignature(encode(example.body), example.signature, example.secret)).toBe(true);
  });

  it("accepts a signature in uppercase hex", async () => {
    const upper = `hmacsha256=${example.signature.slice("hmacsha256=".length).toUpperCase()}`;
    expect(await verifyAppleSignature(encode(example.body), upper, example.secret)).toBe(true);
  });

  it.each([
    ["missing header", null],
    ["empty", ""],
    ["missing scheme", example.signature.slice("hmacsha256=".length)],
    ["wrong scheme", example.signature.replace("hmacsha256=", "hmacsha1=")],
    ["one character off", example.signature.slice(0, -1) + "0"],
    ["too short", example.signature.slice(0, -2)],
    ["not hex", "hmacsha256=" + "z".repeat(64)],
  ])("rejects a bad signature: %s", async (_label, header) => {
    expect(await verifyAppleSignature(encode(example.body), header, example.secret)).toBe(false);
  });

  it("rejects a body that differs by a single byte", async () => {
    expect(await verifyAppleSignature(encode(example.body + " "), example.signature, example.secret)).toBe(false);
  });

  it("rejects a wrong secret", async () => {
    expect(await verifyAppleSignature(encode(example.body), example.signature, "another secret")).toBe(false);
  });
});
