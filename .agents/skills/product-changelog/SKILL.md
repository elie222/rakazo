---
name: product-changelog
description: Add a curated feature highlight to the in-product What's New card on web, desktop, and mobile only when the maintainer explicitly requests an entry.
---

# In-product changelog

Entries live in `packages/core/src/changelog/product-changelog.ts`.

## Entry format

Prepend the entry to `PRODUCT_CHANGELOG` in `packages/core/src/changelog/product-changelog.ts`:

- **`id`**: stable kebab-case slug prefixed with `YYYY-MM-` (e.g. `"2026-12-bot-avatar-styles"`). Never rename once shipped (dismissals are stored by id in Postgres).
- **`publishedAt`**: ISO 8601 UTC timestamp. Accounts created after it skip the entry.
- **`title`**: 2–4 words, sentence case, plain language (avoid technical jargon).
- **`summary`**: one short line explaining what the user can now do. Plain language, no technical jargon, no em-dashes (`—`).
- **`action` & `actionLabel`** (optional): link directly to where the user turns on or uses the feature (`settings` section, `integrations`, `skills`, `templates`, `new-bot`, `routines`, or `url`). Omit if there is no settings/page destination (e.g. a capability users just ask the AI for in chat).
- **`platforms`** (optional): omit for all platforms, or restrict to `["web", "desktop"]`, `["desktop"]`, `["mobile"]`, etc.
- **`preview`** (optional): add a compact live mini-UI `preview` (`ProductChangelogPreviewId`) rendered with real product components on web and mobile so it accurately reflects the UI in both themes.

## Verification

1. Run: `pnpm vitest run packages/core/src/changelog/product-changelog.test.ts apps/web/src/components/account/ProductChangelogCard.test.tsx`
2. If you added a new `ProductChangelogPreviewId` or `ProductChangelogAction`, wire it in `apps/web/src/components/account/ProductChangelogCard.tsx`.
