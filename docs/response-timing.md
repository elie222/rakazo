# Measuring chat latency

Use completed user runs for baseline comparisons. Report failures, cancellations and missing measurements separately. Separate first attempts from retries, tool-heavy turns from single calls, and compare within a model and thinking level.

## Server

The existing run timings measure queue wait from run creation, then first response and total time from the source message when present. First response excludes activity placeholders.

Join worker events on both `run.id` and `run.attempt_id`. Start with user runs where `run.resumed` is false. Group by `run.revision` (when the image sets GIT_SHA), host and `run.process_age_ms` at dispatch to isolate cold processes. Older builds could start the timer after assembly on the first attempt. Keep those builds out of setup comparisons.

- `run.response_timing` reports `run.send_to_model_ms` from the source message timestamp when available, otherwise run creation. `run.attempt_to_model_ms` starts at executor dispatch and includes `run.lookup_ms` and `run.claim_ms`. Claim includes lease and attempt setup. The initial model is recorded even if a later call falls back.
- `run.assembly_timing` includes stopped and failed attempts. Check `run.assembly_outcome`, `run.assembly_last_stage` and the individual stage durations. Parallel work overlaps. Never add discovery, memory, recall, images or other parallel tasks to the serial total.
- Compare `run.assembly_connector_discovery_ms` with `run.assembly_connector_blocked_ms`. The latter is the time discovery alone held up the context join. Zero means other setup covered the wait. Missing means the join or discovery was skipped. This includes all connectors.
- Drill into `mcp.discovery_timing` per `connector.id`. Check `mcp.session`, `mcp.cache_reason`, `mcp.outcome`, `mcp.session_ms`, `mcp.list_ms` and `mcp.list_attempts`. Sessions can be absent after routing changes, restarts or eviction. A cache miss alone cannot identify a deploy. Servers run concurrently and repeated discovery within an attempt is possible.
- `model.credential.read` reports `model.read_ms` for each secret read, including failures. Its timestamp alone cannot identify the start of model inference.
- `run.model_to_first_delta_ms` and `run.model_to_first_text_ms` start at the first logical stream request. Later streams can supply the first text after tools or retries. Compare to `run.first_response` for the first published reply.

The following offsets in `run.response_timing` use the original execution start, including on resume. Subtract offsets within one record. Missing stages were not observed.

- `run.context_ready_ms` covers setup through runtime dispatch.
- `run.model_request_ms` marks the first Pi agent stream invocation, before transport. `run.model_calls` counts logical streams, excluding internal transport retries.
- `run.first_delta_ms` includes thinking and tool arguments. `run.first_text_ms` marks the first nonblank model text, which may still be filtered before delivery.
- `run.runtime_done_ms` marks return from the runtime event consumer.
- Subtract `run.checkpoint_start_ms` from `run.checkpoint_done_ms` to isolate the terminal workspace flush. If the save finishes after the reply timing event, use both offsets from `run.late_checkpoint_timing` for the same run instead.

## Web and desktop

With monitoring enabled, Sentry distributions measure milliseconds from direct chat send to RPC acknowledgement (`chat.send_ack`), first rendered text or supported reply card (`chat.first_reply_paint`), latest distinct committed reply painted for a completed run (`chat.last_reply_paint`), and receipt of the completion event (`chat.completion_received`). These are independent distributions. Do not subtract their percentiles.

Paint is estimated with two animation frames after React commits. It does not guarantee the user saw a message or that embedded media finished loading. Only runs matched after send acknowledgement are tracked. A hidden tab clears outstanding samples. Switching threads, missed events, replies rendered before acknowledgement and silent runs can leave missing measurements. Report sample counts alongside percentiles. No message content or run identifier is passed to the client metric API.

## Hot-path invariants and safeguards

Changes to `threads/send`, `assembleRunTurn`, connector discovery, or prompt assembly can quietly add dozens of DB queries or break prompt/in-process caches. Keep these invariants intact:

1. **DB query budget (`send → first model fetch`)**: `apps/api/src/threads/thread-send-db-budget.postgres.test.ts` enforces hard ceilings on `totalCommands`, `duplicateExtraCommands`, and `emptyRelationCommands` (`0`). Reuse `withReadCache` (`packages/db/src/database/read-cache.ts`) instead of re-reading policy, bot, model credentials, or usable MCP servers; tighten the ceilings whenever you remove queries.
2. **In-process caches and invalidation contracts**:
   - **Per-run read cache** (`withReadCache`): request/run-scoped memoization only; never outlives the call.
   - **Decrypted history LRU** (`packages/db/src/threads/history-message-cache.ts`): bounded by entry count and bytes, keyed on PostgreSQL `xmin` + `(id, includeToolHistory)` so any row update invalidates immediately. Works best when reverse proxies keep a space on one API replica (`lb_policy query callId { fallback header X-Rakazo-Space-Id }` in `infra/compose/Caddyfile.prod`).
   - **Cloud-agent negative cache** (`T3CodeConnections.nonT3Servers` in `packages/adapters/src/providers/cloud-agent/t3code/t3code-connections.ts`): bounded set keyed on immutable `(server.id, server.revision, server.endpoint, server.secretId)` for servers failing structural T3 Code checks (missing `orchestration:operate` scope, non-OAuth, mismatched issuer/resource). Never cache expiry or transient errors.
3. **Deferred connector discovery**: `connectRun` uses `mcpDiscovery: "deferred"` across all triggers (unless a legacy checkpoint requires `"resume"`). Pinned routine watches call `discoverTools` directly with `pinnedWatch: true`; saved `code_mode` routine scripts persist their used deferred `connectorTools` (`toolName → connectorId`) and restore them on replay.
4. **Prompt-cache prefix stability**: Keep per-run timestamps, random IDs, unsorted tool/connector lists, and live turn data out of the cached prefix (`tools`, `system`, pre-prompt history). See `docs/prompts.md`.
