import { createHmac, timingSafeEqual } from "node:crypto";
import { isLoopbackAddress } from "@rakazo/contracts/network-host";

/**
 * The desktop app asks a loopback address whether the stack it manages answers there. Another
 * server can hold that address, so the private stack token never travels to it: the request
 * carries a fresh challenge, and only a server holding the token can answer with its proof.
 * The proof covers what was asked, so a proof obtained by one listener says nothing about
 * another: the challenge, the image the stack runs, and the host it was asked as.
 */
export const DESKTOP_STACK_CHALLENGE_HEADER = "x-rakazo-desktop-stack-challenge";
export const DESKTOP_STACK_PROOF_HEADER = "x-rakazo-desktop-stack-proof";

const CHALLENGE = /^[0-9a-f]{32,128}$/;
const PROOF = /^[0-9a-f]{64}$/;
/** The IPv4 address under the prefix a dual-stack listener reports an IPv4 connection with. */
const IPV4_MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** A challenge as the desktop app generates it: 16 to 64 random bytes as lowercase hex. */
export function isStackChallenge(value: unknown): value is string {
  return typeof value === "string" && CHALLENGE.test(value);
}

/**
 * The host a server was asked as, the way a URL writes it: lowercase, and without the scheme's
 * default port. A request's `Host` header and the `host` of the address asked agree on it.
 * Null when `host` is not a bare host, or a host with a port.
 */
export function normalizeStackIdentityHost(
  host: unknown,
  protocol: "http:" | "https:" = "http:",
): string | null {
  if (typeof host !== "string" || host === "" || /[\s@/?#]/.test(host)) return null;
  try {
    const parsed = new URL(`${protocol}//${host}`);
    // Whatever follows the host in a URL, a path, a query or credentials, is not part of it.
    const bare =
      parsed.pathname === "/" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.username === "" &&
      parsed.password === "";
    return bare ? parsed.host : null;
  } catch {
    return null;
  }
}

/**
 * The loopback address `address` names, as `127.x.x.x` or `::1`, or null for any other address
 * or text. Brackets are dropped, and so is the IPv4-mapped prefix a dual-stack listener reports
 * an IPv4 connection with, so that every spelling of one address compares equal.
 */
export function loopbackIpAddress(address: unknown): string | null {
  if (typeof address !== "string") return null;
  const bare = address.replace(/^\[|\]$/g, "");
  if (!isLoopbackAddress(bare)) return null;
  return IPV4_MAPPED.exec(bare)?.[1] ?? bare;
}

/** What a proof is for, besides the stack token it is derived from. */
export interface StackProofSubject {
  challenge: string;
  /** The image the answering server runs. */
  imageTag: string;
  /** The host it was asked as, as a URL writes it. */
  host: string;
}

/**
 * What a server holding `stackToken` answers to the challenge, for that image at that host.
 * Null when the subject is incomplete, which is no image or no valid host: a server then
 * vouches for nothing. The label keeps the proof from being any other key derived from the same
 * token, such as the local signup key.
 */
export function stackIdentityProof(stackToken: string, subject: StackProofSubject): string | null {
  const host = normalizeStackIdentityHost(subject.host);
  if (subject.imageTag === "" || host === null) return null;
  // A list leaves no doubt where one field ends and the next begins.
  return createHmac("sha256", stackToken)
    .update(
      JSON.stringify([
        "rakazo-desktop-stack-identity-v2",
        subject.challenge,
        subject.imageTag,
        host,
      ]),
    )
    .digest("hex");
}

/**
 * True when `proof` is the one derived from `stackToken` for exactly that challenge, image and
 * host.
 */
export function provesStackIdentity(
  proof: unknown,
  stackToken: string,
  subject: StackProofSubject,
): boolean {
  // The shape is checked first: the comparison then gets equal lengths and always takes the same time.
  if (typeof proof !== "string" || !PROOF.test(proof)) return false;
  if (!isStackChallenge(subject.challenge)) return false;
  const expected = stackIdentityProof(stackToken, subject);
  return expected !== null && timingSafeEqual(Buffer.from(proof), Buffer.from(expected));
}
