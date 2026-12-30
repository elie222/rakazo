export const message =
  "Do not hang up the call by hand before ending the session. signOut, changePassword and deleteAccount in apps/mobile/lib/auth/api-auth.ts already run hangUpBeforeSessionEnd(); anything new that ends the session should call that from lib/api/api-server.ts.";

export const include = ["apps/mobile/**/*.{ts,tsx}"];

export const exclude = ["**/*.{test,spec}.*", "apps/mobile/lib/calls/call-session.ts"];

export const pattern = /\bendCallBeforeSessionEnd\b/g;
