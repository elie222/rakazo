export const message =
  'Do not compare localServiceTrust(...) to decide the private-endpoint gate. Use localServiceRequiresPrivateEndpoint(settings) from network/local-service-endpoint.ts: it fails closed on any mode other than an absent one or "cloud".';

export const include = ["{apps,packages}/**/*.{ts,tsx,mts}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "packages/adapters/src/network/local-service-endpoint.ts",
];

export const pattern = /\blocalServiceTrust\([^)]*\)\s*[!=]==/g;
