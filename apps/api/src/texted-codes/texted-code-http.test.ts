import { createPrivateKey } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  newRelayKeys,
  relayRequestSignature,
  relayResponseSignature,
  serverPublicKey,
  windowsDigest,
} from "./texted-code-http.js";

// The vectors in docs/texted-codes.md: a relay written from the docs alone must match them.
const NONCE = "ab".repeat(16);

describe("the tcr1 protocol", () => {
  it("signs a request over its method, target, time, nonce and body", () => {
    expect(
      relayRequestSignature(Buffer.alloc(32, 0x11), {
        method: "POST",
        target: "/api/v1/texted-codes/codes",
        ts: "1767225600000",
        nonce: NONCE,
        body: '{"cardId":"card_1"}',
      }),
    ).toBe("d94f3df68ba79bcd4cd51442b240cb75334a443277519d9d25cc08c75bfd1386");
  });

  it("signs an answer with the Ed25519 key the relay pins", () => {
    const seed = Buffer.alloc(32, 0x22);
    expect(serverPublicKey(seed).toString("base64url")).toBe(
      "oJql9HpnWYAv-VX43C0qFKXJnSO-l_hkEn_5ODRVpPA",
    );
    const key = createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
      format: "der",
      type: "pkcs8",
    });
    expect(
      relayResponseSignature(
        key,
        NONCE,
        '{"relayId":"tcr_example","userId":"user_1","status":"filled"}',
      ),
    ).toBe(
      "rqCu8gvnNYLOK-qftlCZiw8XRtB-F3mAeWO1Uz3T-owI-a6jd_FkhpB1QuMIjI21znjhhNhV9C1Mws66ci2NBw",
    );
  });

  it("names the cards a relay has whatever their order", () => {
    expect(windowsDigest([{ cardId: "card_b" }, { cardId: "card_a" }])).toBe(
      "1c671d29de1cbb362a08116211ecd1f5f590a0f99e8fccd244c20e6caf4adeb1",
    );
    expect(windowsDigest([])).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("pairs with a string of four dot-separated parts, the key shown only there", () => {
    const keys = newRelayKeys("tcr_example");
    const [version, relayId, request, server, ...rest] = keys.pairing.split(".");
    expect([version, relayId, rest]).toEqual(["tcr1", "tcr_example", []]);
    expect(Buffer.from(request!, "base64url")).toHaveLength(32);
    const stored = JSON.parse(keys.secret) as { request: string; responseSeed: string };
    expect(stored.request).toBe(request);
    expect(
      serverPublicKey(Buffer.from(stored.responseSeed, "base64url")).toString("base64url"),
    ).toBe(server);
  });
});
