import { describe, expect, it } from "vitest";
import {
  DESKTOP_STACK_CHALLENGE_HEADER,
  DESKTOP_STACK_PROOF_HEADER,
  isStackChallenge,
  loopbackIpAddress,
  normalizeStackIdentityHost,
  provesStackIdentity,
  stackIdentityProof,
} from "./desktop-stack-identity.js";
import { localSignupKey } from "./local-signup.js";

const token = "ab".repeat(32);
const subject = { challenge: "cd".repeat(32), imageTag: "v1.0.0", host: "127.0.0.1:45173" };

describe("isStackChallenge", () => {
  it("accepts 16 to 64 bytes of lowercase hex", () => {
    expect(isStackChallenge("0".repeat(32))).toBe(true);
    expect(isStackChallenge(subject.challenge)).toBe(true);
    expect(isStackChallenge("f".repeat(128))).toBe(true);
  });

  it("rejects anything else a request header could carry", () => {
    for (const value of [
      "0".repeat(31),
      "f".repeat(129),
      subject.challenge.toUpperCase(),
      "z".repeat(64),
    ]) {
      expect(isStackChallenge(value)).toBe(false);
    }
    expect(isStackChallenge([subject.challenge])).toBe(false);
    expect(isStackChallenge(undefined)).toBe(false);
  });
});

describe("normalizeStackIdentityHost", () => {
  it("writes a host as the URL of the address does", () => {
    expect(normalizeStackIdentityHost("127.0.0.1:45173")).toBe("127.0.0.1:45173");
    expect(normalizeStackIdentityHost("LOCALHOST:45173")).toBe("localhost:45173");
    expect(normalizeStackIdentityHost("[0:0:0:0:0:0:0:1]:45173")).toBe("[::1]:45173");
    // The scheme's default port is no part of a URL's host.
    expect(normalizeStackIdentityHost("localhost:80")).toBe("localhost");
    expect(normalizeStackIdentityHost("localhost:80", "https:")).toBe("localhost:80");
    expect(normalizeStackIdentityHost("localhost:443", "https:")).toBe("localhost");
  });

  it("rejects what is not a bare host with an optional port", () => {
    for (const host of [
      undefined,
      "",
      " localhost",
      "local host",
      "local\thost",
      "user@localhost",
      "localhost/path",
      "localhost?asked",
      "localhost#fragment",
      "localhost:99999",
      "::1",
      ["localhost"],
    ]) {
      expect(normalizeStackIdentityHost(host)).toBeNull();
    }
  });
});

describe("loopbackIpAddress", () => {
  it("gives each loopback address one spelling", () => {
    expect(loopbackIpAddress("127.0.0.1")).toBe("127.0.0.1");
    expect(loopbackIpAddress("127.0.0.2")).toBe("127.0.0.2");
    expect(loopbackIpAddress("[::1]")).toBe("::1");
    expect(loopbackIpAddress("::1")).toBe("::1");
    expect(loopbackIpAddress("0:0:0:0:0:0:0:1")).toBe("::1");
    // What a listener on both stacks reports for an IPv4 connection, dotted or hex.
    expect(loopbackIpAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(loopbackIpAddress("::ffff:7f00:1")).toBe("127.0.0.1");
    expect(loopbackIpAddress("[::ffff:7f00:1]")).toBe("127.0.0.1");
    expect(loopbackIpAddress("0:0:0:0:0:ffff:7f00:2")).toBe("127.0.0.2");
  });

  it("rejects every other address and text", () => {
    for (const address of [
      "10.0.0.8",
      "::",
      "::ffff:10.0.0.8",
      // Mapped forms of addresses that are not loopback.
      "::ffff:7e00:1",
      "::ffff:c0a8:1",
      "localhost",
      "",
      undefined,
    ]) {
      expect(loopbackIpAddress(address)).toBeNull();
    }
  });
});

describe("stackIdentityProof", () => {
  it("depends on the token, the challenge, the image and the host", () => {
    const proof = stackIdentityProof(token, subject);
    expect(proof).toMatch(/^[0-9a-f]{64}$/);
    for (const other of [
      { token: "ef".repeat(32), ...subject },
      { token, ...subject, challenge: "ef".repeat(32) },
      { token, ...subject, imageTag: "v0.9.9" },
      { token, ...subject, host: "localhost:45173" },
      { token, ...subject, host: "127.0.0.1:45174" },
    ]) {
      expect(stackIdentityProof(other.token, other)).not.toBe(proof);
    }
  });

  it("reads the host as the URL of the address asked writes it", () => {
    // A request says `Host: LOCALHOST:80` where the app asked for `http://localhost`.
    const asked = { ...subject, host: "localhost" };
    const proof = stackIdentityProof(token, asked);
    if (proof === null) throw new Error("No proof for a complete subject.");
    expect(stackIdentityProof(token, { ...subject, host: "LOCALHOST:80" })).toBe(proof);
    expect(provesStackIdentity(proof, token, { ...subject, host: "localhost:80" })).toBe(true);
  });

  it("gives none for no image or for no valid host", () => {
    expect(stackIdentityProof(token, { ...subject, imageTag: "" })).toBeNull();
    expect(stackIdentityProof(token, { ...subject, host: "localhost/path" })).toBeNull();
  });

  it("is no other key derived from the same token", () => {
    expect(stackIdentityProof(token, subject)).not.toBe(localSignupKey(token));
  });

  it("names the two headers of the exchange", () => {
    expect(DESKTOP_STACK_CHALLENGE_HEADER).toBe("x-rakazo-desktop-stack-challenge");
    expect(DESKTOP_STACK_PROOF_HEADER).toBe("x-rakazo-desktop-stack-proof");
  });
});

describe("provesStackIdentity", () => {
  it("accepts the proof derived from that token for that challenge, image and host", () => {
    expect(provesStackIdentity(stackIdentityProof(token, subject), token, subject)).toBe(true);
  });

  it("rejects the proof of another token, challenge, image or host", () => {
    for (const other of [
      { token: "ef".repeat(32), ...subject },
      { token, ...subject, challenge: "ef".repeat(32) },
      { token, ...subject, imageTag: "v0.9.9" },
      { token, ...subject, host: "localhost:45173" },
    ]) {
      const proof = stackIdentityProof(other.token, other);
      if (proof === null) throw new Error("No proof for a complete subject.");
      expect(provesStackIdentity(proof, token, subject)).toBe(false);
    }
  });

  it("rejects a malformed proof without comparing it", () => {
    const proof = stackIdentityProof(token, subject);
    if (proof === null) throw new Error("No proof for a complete subject.");
    for (const value of [null, "", proof.slice(1), `${proof}0`, proof.toUpperCase(), [proof]]) {
      expect(provesStackIdentity(value, token, subject)).toBe(false);
    }
  });

  it("rejects an incomplete subject, whatever proof is offered", () => {
    const offered = stackIdentityProof(token, { ...subject, challenge: "cd" });
    expect(offered).not.toBeNull();
    expect(provesStackIdentity(offered, token, { ...subject, challenge: "cd" })).toBe(false);
    expect(provesStackIdentity(offered, token, { ...subject, imageTag: "" })).toBe(false);
    expect(provesStackIdentity(offered, token, { ...subject, host: "user@localhost" })).toBe(false);
  });
});
