import { createHash, randomBytes } from "node:crypto";

const BOAT_ORIGIN = "https://boat.dev";
const ACCESS_TOKEN_TTL_S = 3600;
/** Boat ends the whole sign-in when a rotated refresh token is used again after this long. */
const REUSE_GRACE_MS = 60_000;

interface Family {
  scopes: string[];
  revoked: boolean;
  sandboxes: Set<string>;
}

/**
 * Boat's OAuth server and the slice of its sandbox API a signed-in token reaches, served through
 * `fetch`. It holds an app to the rules Boat documents: PKCE (S256) codes used once, credentials
 * sent in the form, one-hour access tokens, refresh tokens that rotate, and a reused rotated
 * refresh token ending the sign-in.
 */
export function boatOAuthEmulator(app: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}) {
  const codes = new Map<
    string,
    { challenge: string; redirectUri: string; family: Family; used: boolean }
  >();
  const access = new Map<string, { family: Family; expiresAt: number }>();
  const refresh = new Map<string, { family: Family; rotatedAt?: number }>();
  const sandboxRequests: Array<{ method: string; path: string; token: string }> = [];
  let issued = 0;

  const token = (prefix: string) => `${prefix}-${++issued}-${randomBytes(4).toString("hex")}`;
  const oauthError = (error: string, status = 400) => Response.json({ error }, { status });
  const issue = (family: Family) => {
    const accessToken = token("boat-access");
    const refreshToken = token("boat-refresh");
    access.set(accessToken, { family, expiresAt: Date.now() + ACCESS_TOKEN_TTL_S * 1000 });
    refresh.set(refreshToken, { family });
    return Response.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
      scope: family.scopes.join(" "),
    });
  };

  const tokenEndpoint = (form: URLSearchParams) => {
    if (form.get("client_id") !== app.clientId || form.get("client_secret") !== app.clientSecret) {
      return oauthError("invalid_client", 401);
    }
    if (form.get("grant_type") === "authorization_code") {
      const code = codes.get(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      if (
        !code ||
        code.used ||
        code.redirectUri !== form.get("redirect_uri") ||
        createHash("sha256").update(verifier).digest("base64url") !== code.challenge
      ) {
        return oauthError("invalid_grant");
      }
      code.used = true;
      return issue(code.family);
    }
    if (form.get("grant_type") === "refresh_token") {
      const held = refresh.get(form.get("refresh_token") ?? "");
      if (!held || held.family.revoked) return oauthError("invalid_grant");
      if (held.rotatedAt !== undefined) {
        if (Date.now() - held.rotatedAt > REUSE_GRACE_MS) held.family.revoked = true;
        return oauthError("invalid_grant");
      }
      held.rotatedAt = Date.now();
      return issue(held.family);
    }
    return oauthError("unsupported_grant_type");
  };

  const sandboxApi = (request: Request, path: string) => {
    const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    sandboxRequests.push({ method: request.method, path, token: bearer });
    const held = access.get(bearer);
    if (!held || held.family.revoked || held.expiresAt <= Date.now()) {
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }
    const sandboxId = decodeURIComponent(path.replace("/api/v1/sandboxes/", ""));
    if (!held.family.sandboxes.has(sandboxId)) {
      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    if (request.method === "DELETE") {
      if (!held.family.scopes.includes("sandbox.delete-own")) {
        return Response.json({ ok: false, error: "insufficient_scope" }, { status: 403 });
      }
      held.family.sandboxes.delete(sandboxId);
      return Response.json({ ok: true });
    }
    return Response.json({
      ok: true,
      type: "sandbox",
      sandbox: {
        id: sandboxId,
        name: sandboxId,
        state: "running",
        desktopAvailable: true,
        snapshotAvailable: false,
      },
    });
  };

  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== BOAT_ORIGIN) throw new Error(`Unexpected request to ${url.origin}`);
    if (url.pathname === "/api/boat/oauth2/token" && request.method === "POST") {
      return tokenEndpoint(new URLSearchParams(await request.text()));
    }
    if (url.pathname === "/api/boat/oauth2/revoke" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      if (form.get("client_id") !== app.clientId || form.get("client_secret") !== app.clientSecret)
        return oauthError("invalid_client", 401);
      const held =
        refresh.get(form.get("token") ?? "") ?? access.get(form.get("token") ?? "") ?? undefined;
      if (held) held.family.revoked = true;
      return new Response(null, { status: 200 });
    }
    if (url.pathname.startsWith("/api/v1/sandboxes/")) return sandboxApi(request, url.pathname);
    return Response.json({ ok: false, error: "not_found" }, { status: 404 });
  };

  return {
    fetch,
    sandboxRequests,
    /**
     * The user approves on Boat's consent screen: answers with where Boat sends the browser back.
     * `sandboxes` are the ones this user owns and chose to share with the app.
     */
    approve(authorizeUrl: string, sandboxes: string[] = []): URL {
      const url = new URL(authorizeUrl);
      const param = (name: string) => url.searchParams.get(name) ?? "";
      if (`${url.origin}${url.pathname}` !== `${BOAT_ORIGIN}/api/boat/oauth2/authorize`)
        throw new Error(`Not Boat's authorize endpoint: ${url.href}`);
      if (param("client_id") !== app.clientId) throw new Error("Unknown client");
      if (param("redirect_uri") !== app.redirectUri) throw new Error("Unregistered redirect URI");
      if (param("response_type") !== "code") throw new Error("Only the code flow is allowed");
      if (param("code_challenge_method") !== "S256" || !param("code_challenge"))
        throw new Error("PKCE with S256 is required");
      const code = token("boat-code");
      codes.set(code, {
        challenge: param("code_challenge"),
        redirectUri: param("redirect_uri"),
        family: {
          scopes: param("scope").split(" "),
          revoked: false,
          sandboxes: new Set(sandboxes),
        },
        used: false,
      });
      const back = new URL(app.redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", param("state"));
      return back;
    },
  };
}
