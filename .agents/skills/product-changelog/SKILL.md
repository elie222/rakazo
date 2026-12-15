---
name: product-changelog
description: Add a curated feature highlight to the in-product What's New card shown on web, desktop, and mobile. Use when asked to add an in-product changelog entry, or when considering whether a major new user-facing feature should be announced inside the app.
---

# In-product changelog

Entries live in `packages/core/src/changelog/product-changelog.ts`.

## When to add

- **Never add an entry unasked.** Only add one when the maintainer asks.
- If you just built a big user-facing feature, ask once: _"This is a big feature — should we add it to the in-product changelog?"_

## Entry format

Prepend the entry to `PRODUCT_CHANGELOG` in `packages/core/src/changelog/product-changelog.ts`:

- **`id`**: stable kebab-case slug prefixed with `YYYY-MM-` (e.g. `"2026-12-bot-avatar-styles"`). Never rename once shipped (dismissals are stored by id in Postgres).
- **`publishedAt`**: ISO 8601 UTC timestamp. Accounts created after it skip the entry.
- **`title`**: 2–4 words, sentence case.
- **`summary`**: one short line explaining what the user can now do.
- **`details`** & **`readMoreUrl`** (optional): fuller explanation and blog/changelog link shown when the user clicks the card to open its detail dialog.
- **`action` & `actionLabel`** (optional): link directly to where the user turns on or uses the feature (`settings` section, `integrations`, `skills`, `templates`, `new-bot`, `routines`, or `url`). Omit if there is no settings/page destination (e.g. a capability users just ask the AI for in chat).
- **`platforms`** (optional): omit for all platforms, or restrict to `["web", "desktop"]`, `["desktop"]`, `["mobile"]`, etc.
- **`preview`** or **`graphic`**:
  - For visual UI features, add a compact live mini-UI `preview` (`ProductChangelogPreviewId`) rendered with real product components on web and mobile so it accurately reflects the UI in both themes.
  - Otherwise provide a colorful `graphic` SVG (`viewBox: "0 0 240 76"`) using Rakazo's `botColors` paired with semantic surface tokens (`"card"`, `"border"`, `"foreground"`).

## Verification

1. Run: `pnpm vitest run packages/core/src/changelog/product-changelog.test.ts apps/web/src/components/account/ProductChangelogCard.test.tsx`
2. If you added a new `ProductChangelogPreviewId` or `ProductChangelogAction`, wire it in both `apps/web/src/components/account/ProductChangelogCard.tsx` and `apps/mobile/components/inbox/product-changelog-card.tsx`.
