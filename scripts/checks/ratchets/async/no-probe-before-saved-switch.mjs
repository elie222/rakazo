export const message =
  "Do not block saved-server or parked-account switches on probeApiBase. Only probe brand-new server URLs in app/server.tsx or phone-pairing.ts; saved servers open from local cache and recover if unreachable.";

export const include = ["apps/mobile/{app,components,lib}/**/*.{ts,tsx}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "apps/mobile/app/server.tsx",
  "apps/mobile/lib/auth/phone-pairing.ts",
  "apps/mobile/lib/api/endpoint.ts",
];

export const pattern = /\bprobeApiBase\s*\(/g;
