# AGENTS.md

Rules a check cannot hold. `pnpm checks`, `pnpm lint`, typecheck and the PR metadata job enforce the rest, and each failure names its fix: run them before pushing and follow what they say.

## Product

- Public repository: never commit secrets, `.env` files, private URLs, personal or customer data, or real production data; use fake placeholders. If private data appears, stop and alert the maintainer.
- One product across web, Electron (hosts the web UI) and Expo mobile. Shared behavior, contracts, API logic and reusable UI go in packages; only native navigation, storage, permissions and interactions stay per platform. A core workflow covers every applicable surface or degrades safely for a stated reason.
- No hosted vendor is required to run the core product. A vendor service is welcome when it meets a general need, sits behind a provider-neutral interface in `packages/adapters/src/providers/<family>/<id>/`, and stays off until configured; build the feature behind the interface rather than dropping it. No one-off integrations with a niche company's own API. Outside adapters, declare capabilities in the provider's descriptor and render labels and defaults the server sends. User-picked names (messaging apps, model providers, the integrations catalog) are product data in `packages/core/src` catalogs. Rarely used packages load with dynamic `import()` once configured.
- Configure providers and models through the shared connection settings and standard protocol capabilities, never provider- or model-specific environment variables.
- A/B tests: register in `packages/contracts/src/experiments.ts` (first variant is the control), read with `experiments.variant(key, subjectId)`, tag judged events with `experiments.tags(...)`. They run only when `EXPERIMENTS` lists the key.
- Lifecycle email wording never lives here, only keys and `{placeholders}` (`packages/auth/src/email-copy/email-keys.ts`).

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
- Keep `threads/send` and `assembleRunTurn` within the DB query budget (`apps/api/src/threads/thread-send-db-budget.postgres.test.ts`) and preserve the hot-path cache and deferred-discovery invariants in `docs/response-timing.md`.
- Let the model interpret intent across languages, typos and paraphrases. Avoid matching user phrases with regexes in code or prescribing exact trigger words in prompts. Enforce permissions and validate structured actions in code.
- For prompt or tool description changes, report the evals you ran and their results under `## Tested` (`pnpm test:evals:compare`). If you skipped them, say “Evals not run” and explain why.

## Code and tests

- Keep code simple: reuse existing primitives and one source of truth, no speculative abstractions or unused flexibility. Comment only when the code cannot explain why. Group files into topic folders.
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

## Modo de trabajo en Ideavo (VINCULANTE, 2026-12-23)

Fuente: Skills-Master, skill `ideavo-modo-de-trabajo` (ES), fusionada en `main` el 2026-12-23 (PR #27). Complementa la política de ramas y el proceso por fases de este archivo; no los sustituye. Si choca con una regla anterior de ramas o de entornos, prevalece la regla anterior y se detiene solo la acción afectada hasta resolverlo con el propietario.

- **Una tarea por bloque.** Un bloque es una unidad con principio y final: una función, una corrección con su prueba, una migración, un despliegue preparado. La tarea se nombra por el resultado, no por la actividad. Al cerrar el bloque se anota qué quedó hecho, qué se verificó y qué queda abierto. No se mezclan dos bloques en una tarea.
- **Continuidad dentro de la sesión viva.** Mientras haya una sesión levantada que sirva, el trabajo continúa dentro de ella. Se abre tarea nueva solo cuando el bloque anterior está cerrado, la sesión murió o el trabajo necesita otro entorno. Cada tarea nueva levanta su propio sandbox, y ahí es donde se atasca la creación de sesión.
- **Compactación al aviso de límite de contexto.** Se compacta cuando el sistema avisa, no antes. Antes de compactar se deja escrito en el hilo qué está hecho, qué falta y qué decisiones se tomaron. Si la sesión se compacta en bucle, se reducen las herramientas MCP activas a las necesarias.
- **Cuando el sandbox no levanta sesión.** Si la tarea se queda en «Almost ready»: reiniciar el servidor de desarrollo del sandbox, reenviar el encargo con el mismo texto y, si tras dos intentos sigue igual, parar y avisar. No se abre otra tarea para probar.
- **Verificación antes de push.** Suite de pruebas y comprobación de tipos. Verde significa suite completa en verde y tipos sin errores; un fallo conocido y documentado no cuenta como verde. Lo que falle se arregla o se queda fuera del commit. Se verifica en desarrollo; Preview se reserva para la pasada final.
- **Integración de cada bloque.** La rama de trabajo es el tronco donde Ideavo commitea: cada bloque queda integrado ahí al cerrarse, con su verificación hecha, sin abrir una rama por bloque. La rama estable recibe solo entregas cerradas, por fusión desde GitHub con squash, un commit por entrega firmado por GitHub. Preview y producción no reciben commits: avanzan desde la rama estable y apuntan a un SHA congelado.
- **Reglas que evitan los conflictos de cientos de archivos.** Una sesión viva por repositorio y área; traer la rama de trabajo al empezar cada bloque; bloques cortos; pausar las conversaciones de Ideavo durante la promoción; regenerar los ficheros generados en vez de fusionarlos; separar por directorio los bloques que vayan en paralelo.
- **Push solo a `desarrollo`**, salvo orden expresa del propietario. Los pull request quedan abiertos y sin fusionar hasta que él lo pida. Producción no se toca sin su OK expreso, con copia previa y vuelta atrás escrita. Ideavo hace autocommit al cerrar sesión y puede empujar a la rama por defecto: comprobar la rama antes de empezar y después de cerrar.
- **Avisos.** Al cerrar un bloque: qué se hizo, qué se verificó y qué queda. Cuando algo bloquea: síntoma exacto, lo intentado y la decisión que hace falta. No se avisa de cada paso intermedio.
- **Parada.** Dos intentos fallidos de recuperar el sandbox; verificación en rojo que no se resuelve sin cambiar el alcance del bloque; necesidad de tocar producción o de fusionar sin autorización del propietario.
