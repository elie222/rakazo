import path from "node:path";
import {
  isStackChallenge,
  loopbackIpAddress,
  provesStackIdentity,
} from "@rakazo/core/node/desktop-stack-identity";
import { isLoopbackAliasOfManagedStack, normalizeServerUrl } from "../setup/setup-config.js";
import { readPrivateFile } from "../setup/setup-store.js";

/**
 * Whether the server at a loopback address is the stack this app manages, and so is one the app
 * has running. Whatever loopback spelling of the stack's own origin is asked, the question
 * carries only a fresh challenge: a proof derived from the stack's private token is what says
 * the answer came from the stack, and nothing secret travels to a listener that cannot give it.
 */

/** What a listener answered to the app's challenge: the proof it gave, if any, and the image its body named. */
export interface StackIdentityAnswer {
  proof: string | null;
  imageTag: string | null;
}

/** The question the app puts to an address it has not proved to be the stack. */
export interface StackIdentityRequest {
  /** A loopback spelling of the stack's own origin. */
  url: string;
  /** The one loopback address the stack's web server is bound to: the only one asked. */
  bindAddress: string;
  challenge: string;
}

/**
 * What proves a stack's identity: its private token file, the image it runs, and the two ways
 * the app asks a server about it. Each stack is given all of it.
 */
export interface StackIdentity {
  stackDir: string;
  imageTag: string;
  /** Returns the authenticated running image tag, or null for any other listener. */
  probe: (url: string, signal: AbortSignal, token: string) => Promise<string | null>;
  /**
   * Asks who answers at the request's `url`, a loopback spelling of the stack's own origin, at the
   * request's `bindAddress` alone. Only a fresh challenge travels there, never the token. Resolves
   * to what that address answered, and to nothing when `url` does not name it, or another address
   * of the name accepts connections.
   */
  proveIdentity: (
    request: StackIdentityRequest,
    signal: AbortSignal,
  ) => Promise<StackIdentityAnswer[]>;
  randomHex: (bytes: number) => string;
}

export const STACK_TOKEN_FILE = ".desktop-stack-token";
/** The stack's private token: 32 random bytes as lowercase hex. */
export const STACK_TOKEN = /^[a-f0-9]{64}$/;
const MAX_STACK_TOKEN_BYTES = 1024;

/** The stack's private token from its file, or null when it has none that is well formed. */
export async function readStackToken(dir: string): Promise<string | null> {
  const raw = await readPrivateFile(path.join(dir, STACK_TOKEN_FILE), MAX_STACK_TOKEN_BYTES);
  const token = raw?.trim() ?? "";
  return STACK_TOKEN.test(token) ? token : null;
}

/** A server on loopback answers at once, so only a listener that is not the stack takes longer. */
const IDENTITY_PROBE_TIMEOUT_MS = 2_000;

/**
 * The image the app-managed stack runs at `url`, its own origin: what a server that holds the
 * app's private token answers there, and null for any other listener. Whether it is the image
 * the app wants is a question about reuse, not about ownership.
 */
export async function runningStackImage(
  identity: StackIdentity,
  url: string,
): Promise<string | null> {
  const token = await readStackToken(identity.stackDir);
  if (token === null) return null;
  try {
    return await identity.probe(url, AbortSignal.timeout(IDENTITY_PROBE_TIMEOUT_MS), token);
  } catch {
    return null;
  }
}

/**
 * The image of the stack that answers at `url`, its own origin or a loopback spelling of it,
 * under a question that carries only a fresh challenge, never the token, whatever answers
 * there: another server can hold any of the addresses, and a server that took the stack's place
 * after it stopped proves nothing and learns nothing.
 *
 * The question goes to `bindAddress`, the one address the stack's web server is bound to, as the
 * host of `url`, and the answer counts only when that address answered with the proof derived
 * from the token, for a fresh challenge, for the host of `url` and for the image the answer
 * names, and no other address of the name accepts connections. The proof covers that image, so
 * an answer cannot name another. The stack's own origin names its own address, so it is asked
 * there even where no bind address is on record.
 *
 * Null when no listener there proved itself: a server from before the challenge, or any fresh
 * listener, answers without a proof.
 */
export async function stackImageAt(
  identity: StackIdentity,
  url: string,
  origin: string,
  /** The one loopback address the stack's web server is bound to, or null when it is any other. */
  bindAddress: string | null,
): Promise<string | null> {
  const requested = normalizeServerUrl(url);
  const own = normalizeServerUrl(origin);
  if (requested === null || own === null) return null;
  if (requested !== own && !isLoopbackAliasOfManagedStack(requested, own)) return null;
  const ask = bindAddress ?? (requested === own ? loopbackIpAddress(new URL(own).hostname) : null);
  if (ask === null) return null;
  const token = await readStackToken(identity.stackDir);
  if (token === null) return null;
  const challenge = identity.randomHex(32);
  if (!isStackChallenge(challenge)) return null;
  const host = new URL(requested).host;
  try {
    const answers = await identity.proveIdentity(
      { url: requested, bindAddress: ask, challenge },
      AbortSignal.timeout(IDENTITY_PROBE_TIMEOUT_MS),
    );
    // A listener that answers without proving itself is one the app window could reach.
    let imageTag: string | null = null;
    for (const answer of answers) {
      if (
        answer.imageTag === null ||
        !provesStackIdentity(answer.proof, token, { challenge, imageTag: answer.imageTag, host })
      )
        return null;
      imageTag = answer.imageTag;
    }
    return imageTag;
  } catch {
    return null;
  }
}

/**
 * True when the app-managed stack answers at `url`, its own origin or a loopback spelling of it,
 * proved as `stackImageAt` asks. Where no listener proved itself, only at the stack's own origin
 * can `ownStackRunning` then be asked, evidence from this computer alone that the app's own
 * stack is running there, which the app recorded itself and which no other server can share:
 * whoever answers there while it runs is the stack.
 */
export async function stackAnswersAt(
  identity: StackIdentity,
  url: string,
  origin: string,
  /** The one loopback address the stack's web server is bound to, or null when it is any other. */
  bindAddress: string | null,
  ownStackRunning?: () => Promise<boolean>,
): Promise<boolean> {
  if ((await stackImageAt(identity, url, origin, bindAddress)) !== null) return true;
  const requested = normalizeServerUrl(url);
  const own = normalizeServerUrl(origin);
  return (
    requested !== null && own !== null && requested === own && (await ownStackRunning?.()) === true
  );
}
