import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";

/** Stored hashed (see `verification.storeIdentifier`), so the table never holds a usable code. */
export const MOBILE_PASSKEY_CODE_PREFIX = "mobile-passkey-";

/** Browser passkey sign-in page for mobile clients connecting to unassociated custom servers. */
export const MOBILE_PASSKEY_SIGN_IN_PATH = "/api/auth/mobile-passkey";

const CODE_EXPIRES_MS = 5 * 60_000;
const CHALLENGE_HEADER = "x-mobile-passkey-challenge";
const CODE_HEADER = "x-mobile-passkey-code";
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MOBILE_CALLBACK_URL = "rakazo://sign-in";
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

function sameChallenge(stored: string, candidate: string): boolean {
  const left = Buffer.from(stored);
  const right = Buffer.from(candidate);
  return left.length === right.length && timingSafeEqual(left, right);
}

const invalidCode = () =>
  new APIError("BAD_REQUEST", {
    message: "This sign-in has expired. Sign in again.",
    code: "INVALID_SIGN_IN_CODE",
  });

const MOBILE_PASSKEY_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Sign in to Rakazo</title>
<link rel="stylesheet" href="/api/auth/mobile-passkey.css">
</head>
<body>
<main>
  <h1>Sign in to Rakazo</h1>
  <button id="continue" type="button">Continue with passkey</button>
  <p id="error" role="alert" hidden></p>
</main>
<script src="/api/auth/mobile-passkey.js" defer></script>
</body>
</html>`;

const MOBILE_PASSKEY_CSS = `:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#fff;color:#111}
main{width:100%;max-width:340px;text-align:center}
h1{margin:0 0 24px;font-size:28px;font-weight:500;letter-spacing:-.02em}
button{width:100%;min-height:48px;padding:12px 20px;border:0;border-radius:999px;background:#111;color:#fff;font:inherit;font-size:16px;font-weight:600;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
#error{margin:16px 0 0;font-size:14px;color:#c62828}
@media(prefers-color-scheme:dark){
  body{background:#111;color:#f5f5f5}
  button{background:#fff;color:#111}
  #error{color:#f87171}
}`;

const MOBILE_PASSKEY_JS = `(() => {
  const button = document.getElementById("continue");
  const errorEl = document.getElementById("error");
  const challenge = new URLSearchParams(window.location.search).get("challenge") || "";
  const CANCELLED_ERRORS = new Set(["NotAllowedError", "AbortError"]);
  let busy = false;

  async function readJson(response) {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = !message;
  }

  function fromBase64Url(value) {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function toBase64Url(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  }

  async function run(auto) {
    if (busy) return;
    if (!window.PublicKeyCredential || !navigator.credentials) {
      showError("Passkeys are not supported in this browser.");
      button.disabled = true;
      return;
    }
    busy = true;
    button.disabled = true;
    showError("");
    try {
      const optRes = await fetch("/api/auth/passkey/generate-authenticate-options", {
        credentials: "include",
      });
      const options = await readJson(optRes);
      if (!optRes.ok || !options || typeof options.challenge !== "string") {
        throw new Error((options && options.message) || "Could not continue");
      }
      const publicKey = {
        ...options,
        challenge: fromBase64Url(options.challenge),
        ...(Array.isArray(options.allowCredentials)
          ? {
              allowCredentials: options.allowCredentials.map((cred) => ({
                ...cred,
                id: fromBase64Url(cred.id),
              })),
            }
          : {}),
      };
      const cred = await navigator.credentials.get({ publicKey });
      if (!cred || !cred.response) return;
      const assertion = {
        id: cred.id,
        rawId: toBase64Url(cred.rawId),
        type: cred.type,
        authenticatorAttachment: cred.authenticatorAttachment || undefined,
        clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
        response: {
          authenticatorData: toBase64Url(cred.response.authenticatorData),
          clientDataJSON: toBase64Url(cred.response.clientDataJSON),
          signature: toBase64Url(cred.response.signature),
          ...(cred.response.userHandle
            ? { userHandle: toBase64Url(cred.response.userHandle) }
            : {}),
        },
      };
      const verifyRes = await fetch("/api/auth/passkey/verify-authentication", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "${CHALLENGE_HEADER}": challenge,
        },
        body: JSON.stringify({ response: assertion }),
      });
      const code = verifyRes.headers.get("${CODE_HEADER}");
      if (!verifyRes.ok || !code) {
        const body = await readJson(verifyRes);
        throw new Error((body && body.message) || "Could not continue");
      }
      window.location.replace("${MOBILE_CALLBACK_URL}?code=" + encodeURIComponent(code));
    } catch (err) {
      const name = err && typeof err === "object" ? err.name : "";
      if (CANCELLED_ERRORS.has(name)) {
        if (!auto) showError("");
      } else {
        showError(err && err.message ? err.message : "Could not continue");
      }
    } finally {
      busy = false;
      button.disabled = false;
    }
  }

  button.addEventListener("click", () => {
    void run(false);
  });
  void run(true);
})();`;

/**
 * Browser passkey sign-in for mobile apps on custom servers. Native passkey APIs only work for
 * domains baked into the binary's associated domains, so unassociated servers run WebAuthn in an
 * auth browser session and hand back a PKCE-bound one-time code to `rakazo://sign-in`.
 */
export function mobilePasskeySignIn(webOrigin: string): BetterAuthPlugin {
  return {
    id: "mobile-passkey",
    hooks: {
      after: [
        {
          matcher: (ctx) => ctx.path === "/passkey/verify-authentication",
          handler: createAuthMiddleware(async (ctx) => {
            const challenge = ctx.headers?.get(CHALLENGE_HEADER);
            if (!challenge || !CHALLENGE_PATTERN.test(challenge)) return;
            const headers = ctx.context.responseHeaders;
            const name = ctx.context.authCookies.sessionToken.name;
            const token = headers
              ?.getSetCookie()
              .find((cookie) => cookie.startsWith(`${name}=`))
              ?.split(";")[0]
              ?.slice(name.length + 1);
            if (!token) return;
            const code = randomBytes(32).toString("base64url");
            await ctx.context.internalAdapter.createVerificationValue({
              identifier: `${MOBILE_PASSKEY_CODE_PREFIX}${code}`,
              value: JSON.stringify({
                challenge,
                token: await symmetricEncrypt({
                  key: ctx.context.secretConfig,
                  data: decodeURIComponent(token),
                }),
              }),
              expiresAt: new Date(Date.now() + CODE_EXPIRES_MS),
            });
            ctx.setHeader(CODE_HEADER, code);
          }),
        },
      ],
    },
    endpoints: {
      startMobilePasskey: createAuthEndpoint(
        "/mobile-passkey/start",
        { method: "POST" },
        async (ctx) => {
          const verifier = randomBytes(32).toString("base64url");
          const url = new URL(MOBILE_PASSKEY_SIGN_IN_PATH, webOrigin);
          url.searchParams.set("challenge", challengeOf(verifier));
          return ctx.json({ url: url.href, verifier });
        },
      ),
      mobilePasskeyPage: createAuthEndpoint("/mobile-passkey", { method: "GET" }, async (ctx) => {
        const challenge = ctx.request
          ? new URL(ctx.request.url).searchParams.get("challenge")
          : null;
        if (!challenge || !CHALLENGE_PATTERN.test(challenge)) {
          return new Response("Invalid sign-in request", {
            status: 400,
            headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
          });
        }
        return new Response(MOBILE_PASSKEY_HTML, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": CSP,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          },
        });
      }),
      mobilePasskeyCss: createAuthEndpoint("/mobile-passkey.css", { method: "GET" }, async () => {
        return new Response(MOBILE_PASSKEY_CSS, {
          status: 200,
          headers: {
            "content-type": "text/css; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }),
      mobilePasskeyJs: createAuthEndpoint("/mobile-passkey.js", { method: "GET" }, async () => {
        return new Response(MOBILE_PASSKEY_JS, {
          status: 200,
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }),
      exchangeMobilePasskey: createAuthEndpoint(
        "/mobile-passkey/exchange",
        { method: "POST" },
        async (ctx) => {
          const { code, verifier } = (ctx.body ?? {}) as { code?: unknown; verifier?: unknown };
          if (typeof code !== "string" || typeof verifier !== "string" || !code || !verifier)
            throw invalidCode();
          // Consuming is atomic, so a code works once, and a wrong verifier spends it too.
          const stored = await ctx.context.internalAdapter.consumeVerificationValue(
            `${MOBILE_PASSKEY_CODE_PREFIX}${code}`,
          );
          if (!stored) throw invalidCode();
          const { challenge, token } = JSON.parse(stored.value) as {
            challenge: string;
            token: string;
          };
          if (!sameChallenge(challenge, challengeOf(verifier))) throw invalidCode();
          return ctx.json({
            token: await symmetricDecrypt({ key: ctx.context.secretConfig, data: token }),
          });
        },
      ),
    },
  };
}
