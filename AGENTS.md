# AGENTS.md

Rules a check cannot hold. `pnpm checks`, `pnpm lint`, typecheck and the PR metadata job enforce the rest, and each failure names its fix: run them before pushing and follow what they say.

## Product

- Public repository: never commit secrets, `.env` files, private URLs, personal or customer data, or real production data; use fake placeholders. If private data appears, stop and alert the maintainer.
- One product across web, Electron (hosts the web UI) and Expo mobile. Shared behavior, contracts, API logic and reusable UI go in packages; only native navigation, storage, permissions and interactions stay per platform. A core workflow covers every applicable surface or degrades safely for a stated reason. Exact (the Rust app) is alpha: change it only when required.
- No hosted vendor is required to run the core product. A vendor service is welcome when it meets a general need, sits behind a provider-neutral interface in `packages/adapters/src/providers/<family>/<id>/`, and stays off until configured; build the feature behind the interface rather than dropping it. No one-off integrations with a niche company's own API. Outside adapters, declare capabilities in the provider's descriptor and render labels and defaults the server sends. User-picked names (messaging apps, model providers, the integrations catalog) are product data in `packages/core/src` catalogs. Rarely used packages load with dynamic `import()` once configured.
- Configure providers and models through the shared connection settings and standard protocol capabilities, never provider- or model-specific environment variables.
- A/B tests: register in `packages/contracts/src/experiments.ts` (first variant is the control), read with `experiments.variant(key, subjectId)`, tag judged events with `experiments.tags(...)`. They run only when `EXPERIMENTS` lists the key.
- Lifecycle email wording never lives here, only keys and `{placeholders}` (`packages/auth/src/email-copy/email-keys.ts`).
- In-product changelog (`packages/core/src/changelog/product-changelog.ts`): never add entries unasked; for a major user-facing feature, ask whether to add it and follow the `product-changelog` skill.

## UI

- Use the `ui-design` skill for any UI work.
- Start by asking what can be removed. Show advanced capability only when relevant; no explainer text that repeats the interface. Minimal never means unexplained: a newcomer can tell what each control acts on, a picker carries a label, one job uses one kind of control, and no raw id reaches the screen. Order lists by what matters most to users.
- On mobile use native controls (Expo UI SwiftUI, native header items, menus, alerts, pickers, switches) wherever they exist.

## Architecture

- Frontends express intent and render state; the backend owns orchestration, authorization, validation, retries, recovery and provider translation.
- Work starts at once in the process that has it: never wait on a queue, worker slot, global cap or polling loop. Graphile Worker is only the durable backup: record a keyed backup job in the same transaction (run-at = attempt timeout plus margin), do the work after commit, delete the job on success, move it to now on a clean failure. Limit only the specific resource that needs it; coordinate across processes with Postgres transactions, leases and notifications. Sweeps are a slow safety net. Delivery is at-least-once, so make side effects idempotent.
- Clients never poll: read once, then re-read when the server publishes a content-free signal on a narrow topic over `notifications.subscribe` after the write commits. Reconnect, focus and foreground are the catch-up.
- Migrations must keep working with the previous release's code (it runs alongside during deploys). Drop a column or table in a migration whose first line is `-- deferred`, and make a dropped column nullable or defaulted while it waits; rename by add, backfill, switch, then deferred drop. Code kept only for the previous release carries `compat-shim(after vX.Y.Z)`.
- A refusal the caller caused is a domain error extending `ClientError` from `@rakazo/core`; let it propagate.
- Treat auth, secrets, sandbox boundaries, host commands and integrations as security-sensitive.
- Keep model-facing text in `*.prompt.ts` and `*.tool-definition.ts` (`docs/prompts.md`). State the general rule in the fewest words that preserve behavior. Keep per-run data out of the cached prefix.
- Let the model interpret intent across languages, typos and paraphrases. Avoid matching user phrases with regexes in code or prescribing exact trigger words in prompts. Enforce permissions and validate structured actions in code.
- For prompt or tool description changes, report the evals you ran and their results under `## Tested` (`pnpm test:evals:compare`). If you skipped them, say “Evals not run” and explain why.

## Code and tests

- Keep code simple: reuse existing primitives and one source of truth, no speculative abstractions or unused flexibility. Comment only when the code cannot explain why. Group files into topic folders.
- Reach for the shared primitives (`retry`, `pollUntil`, `bestEffort`, `withLease`, `readJsonColumn`, `useSave`, `useTimeout`, `deferred`, `flush`...); the checks name the right one when you miss.
- Add a test only for a behavior no existing test would catch breaking; call functions directly instead of mocking modules. Tests are deterministic and offline. Process-starting tests go in `vitest.processes.json`.
- Do not write tests that: exercise plain Zod, framework, or runtime primitives with no custom logic; mirror static copy or RN styles; echo arguments through mocks on thin wrappers; or duplicate coverage already in shared package or `.postgres.test.ts` suites.
- Leave the desktop and web E2E suites to CI; run the tests that cover your change locally.
- Marketing pages (`apps/www`) may name vendors and need no new tests; check them visually and with a build.

## Pull requests

- One feature or fix per PR. Write title, description, commits and replies for a public reader: plain words, no business metrics, nothing that identifies a person, machine or account.
- Description: `## What` (plain-language), `## Why` (product reason), `## Changes` (decisions a reviewer needs, at most ~8 bullets), optional `## Risk`, `## Tested` (kinds of tests, what was not tested). Under ~350 words. For schema, UI or prompt changes, say why a smaller change would not do; quote any new user-facing copy and why it must be there. Embed the CI screenshot for UI changes.
- After opening a PR, follow `.agents/skills/pr-watch/SKILL.md` until CI and review bots finish. Before fixing a bot finding, decide whether the code belongs; refute wrong findings with evidence instead of adding guards, and fix real ones in one push.
- When reviewing a PR, judge it against this file and recommend removing code that does not belong.
- New convention that can be checked mechanically: add a check under `scripts/checks/` (see its README) instead of prose here.
