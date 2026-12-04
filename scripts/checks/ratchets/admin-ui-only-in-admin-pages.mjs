export const message =
  "Admin-only UI lives on the /admin pages (an `Admin…Page` file). Admins use the rest of the app as a regular user, so never read `isAdmin` to show extra controls elsewhere; add a section to an admin page instead.";

export const include = [
  "apps/web/src/**/*.{ts,tsx}",
  "apps/desktop/src/**/*.{ts,tsx}",
  "apps/mobile/**/*.{ts,tsx}",
  "packages/chat-ui/src/**/*.{ts,tsx}",
];

export const exclude = ["**/*.{test,spec}.*", "**/Admin*Page.tsx", "**/node_modules/**"];

export const pattern = /\bisAdmin\b/g;
