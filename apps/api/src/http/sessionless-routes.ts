/**
 * The sessionless routes outside services deliver to: webhooks, inbound email and provider events.
 * The inbound listener answers only these, so the app itself can stay off the internet.
 */
export const INBOUND_DELIVERY_ROUTES = {
  "POST /api/v1/bots/:botId/webhook": "the bot's webhook secret as a bearer token",
  "POST /api/v1/bots/:botId/github": "a body signature made with the bot's webhook secret",
  "POST /api/v1/triggers/webhook/:provider":
    "the trigger provider's signature or push identity, verified by its adapter",
  "POST /api/meetings/calendar/webhook": "the calendar provider’s timestamped body signature",
  "POST /api/meetings/events": "the meeting provider’s timestamped body signature",
  "POST /api/v1/email/inbound": "the mail relay's shared secret as a bearer token",
  "ALL /api/v1/messaging/webhook/:provider": "the platform's signature, checked by its adapter",
  "ALL /api/v1/messaging/webhook/:provider/:installationId":
    "the platform's signature, checked by its adapter",
  "POST /api/v1/phone/webhook": "the platform's signature, checked by its adapter",
  "POST /api/v1/billing/store/webhook":
    "the store push identity and audience, verified by its adapter",
  "POST /api/v1/billing/store/app-store/webhook":
    "the store signature and certificate chain, verified by its adapter",
  "POST /api/v1/billing/webhook": "the billing provider's signature, checked by its adapter",
  "POST /api/phone-calls/events": "the telephony provider's signature over the URL and body",
  "POST /api/phone-calls/inbound": "the telephony provider's signature over the URL and body",
} as const satisfies Readonly<Record<string, string>>;

/**
 * Every raw route that answers a request with no signed-in session, with how it knows its caller.
 * RPC procedures share one sign-in step; a raw route checks its caller itself, so one that is not
 * listed here must refuse a request that carries no credentials.
 *
 * A key with a query names one branch of a route that otherwise refuses. No probe can find such a
 * branch, so a route that answers a query, header or body field before checking its caller lists
 * that branch here.
 */
export const SESSIONLESS_ROUTES: Readonly<Record<string, string>> = {
  ...INBOUND_DELIVERY_ROUTES,
  "GET /api/v1/billing/plans": "public: plan prices and allowances for the pricing page",
  "GET /api/auth/capabilities": "public: sign-in options and whether first-account setup is open",
  "POST /api/auth/first-account":
    "the private operator-issued link, consumed when the first account is created",
  "GET /api/auth/*": "the auth library: its own credential and session checks, on account tables",
  "POST /api/auth/*": "the auth library: its own credential and session checks, on account tables",
  "GET /api/auth/scim/v2/*": "the directory's bearer token",
  "POST /api/auth/scim/v2/*": "the directory's bearer token",
  "PUT /api/auth/scim/v2/*": "the directory's bearer token",
  "PATCH /api/auth/scim/v2/*": "the directory's bearer token",
  "DELETE /api/auth/scim/v2/*": "the directory's bearer token",
  "GET /api/v1/email/unsubscribe": "a signed token in the link, bound to one user",
  "POST /api/v1/email/unsubscribe": "a signed token in the link, bound to one user",
  "GET /api/meetings/media": "public: static meeting camera page, no session data",
  "GET /api/meetings/media/tile.css": "public: static camera tile styles",
  "GET /api/meetings/media/mark.webp": "public: static camera tile mark",
  "GET /api/meetings/media/font.woff": "public: static camera tile font",
  "GET /api/meetings/media/bridge.js": "public: static camera media bridge",
  "GET /api/meetings/media/audio-worklet.js": "public: static audio worklet",
  "GET /api/meetings/media/session": "a signed expiring bearer grant scoped to one meeting",
  "POST /api/meetings/media/turn": "a signed expiring bearer grant scoped to one admitted meeting",
  "POST /api/meetings/media/status": "a signed expiring bearer grant scoped to one meeting",
  "GET /api/meetings/calendar/oauth/callback":
    "a fixed mobile relay or one-time Desktop loopback state; web completion requires the initiating user",
  "GET /api/meetings/calendar/oauth/desktop":
    "a short-lived opaque state tied to the initiating Desktop sign-in session",
  "GET /api/v1/messaging/install/slack/callback":
    "none: redirects to the web app, where the signed-in installer finishes; no database",
  "GET /api/v1/billing/return?client=mobile":
    "none: redirects to the mobile app's own link, a constant the request cannot change; no database",
  "GET /api/account/export": "a one-time token in the link, issued to the signed-in user",
  "GET /api/bots/export": "a one-time token in the link, issued to a signed-in member",
  "GET /api/v1/integration-claims/confirm": "a one-time token in the emailed link",
  "GET /api/v1/pages/shared/:token": "public to anyone holding the page's share link",
  "GET /api/v1/pages/shared/:token/images/:imageId":
    "public to anyone holding the page's share link, for a picture its current version shows",
  "GET /api/v1/integration-claims": "public: approved claims, read when the marketing site builds",
  "GET /api/v1/plugin-submissions/approved":
    "public: approved plugins, read when the marketing site builds",
  "GET /api/v1/plugin-submissions/:id/share":
    "public: share page for an approved plugin, when share cards are configured",
  "GET /api/v1/plugin-submissions/:id/share.jpg":
    "public: congratulations card image for an approved plugin, when share cards are configured",
  "POST /api/v1/plugin-submissions": "public: anyone may submit a plugin, limited per address",
  "POST /api/v1/plugin-submissions/preview":
    "public: reads a public GitHub repository anonymously, limited per address",
  "GET /api/v1/assets/mermaid.js": "public: a script that is the same for every caller",
  "GET /api/v1/assets/page-runtime.js": "public: a script that is the same for every caller",
  "GET /api/v1/assets/chart-runtime.js": "public: a script that is the same for every caller",
  "GET /api/v1/openapi.json": "public: the API's description, the same for every caller",
  "GET /.well-known/apple-app-site-association":
    "public: the apps this domain's passkeys work in, from configuration",
  "GET /.well-known/assetlinks.json":
    "public: the apps this domain's passkeys work in, from configuration",
  "GET /.well-known/oauth-authorization-server": "public: MCP sign-in server metadata",
  "GET /.well-known/oauth-protected-resource": "public: MCP resource metadata",
  "GET /.well-known/oauth-protected-resource/api/mcp": "public: MCP resource metadata",
  "POST /api/monitoring/desktop-sso": "public: rate-limited anonymous sign-in diagnostics only",
  "GET /api/monitoring/config": "public: where clients send error reports, from configuration",
  "POST /api/monitoring/tunnel": "public: forwards an error report to the configured project only",
  "POST /api/monitoring/native/:surface/api/0/envelope/":
    "public: forwards an error report to the configured project only",
  "POST /api/csp-report": "public: logs a browser's policy violation report, limited per address",
  "GET /api/devices/connect":
    "none: only says to upgrade; the socket is upgraded before the app, by the device's token",
  "GET /api/dev/emails": "public in development only: mail the loopback-only emulator captured",
  "GET /health": "public: liveness, a constant body",
  "GET /ready": "public: readiness, no deployment details",
  "GET /internal/health":
    "operators on the deployment's own network: 404 for a public or proxy-forwarded caller",
  "GET /internal/metrics":
    "operators on the deployment's own network: Prometheus text metrics, 404 for a public or proxy-forwarded caller",
};
