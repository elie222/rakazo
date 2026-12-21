# Measuring chat latency

Use completed user runs for baseline comparisons. Report failures, cancellations and missing measurements separately. Separate first attempts from retries, tool-heavy turns from single calls, and compare within a model and thinking level.

## Server

The existing run timings measure queue wait from run creation, then first response and total time from the source message when present. First response excludes activity placeholders.

Join the worker event `run.response_timing` by `run.id`. Each invocation reports offsets in milliseconds from run.startedAt (falling back to local setup time when absent). A resumed run can have multiple records. Subtract offsets within one record. Missing stages were not observed.

- `run.context_ready_ms` covers setup through runtime dispatch.
- `run.model_request_ms` marks the first Pi agent stream invocation, before transport. `run.model_calls` counts logical streams, excluding internal transport retries.
- `run.first_delta_ms` includes thinking and tool arguments. `run.first_text_ms` marks the first nonblank model text, which may still be filtered before delivery.
- `run.runtime_done_ms` marks return from the runtime event consumer.
- Subtract `run.checkpoint_start_ms` from `run.checkpoint_done_ms` to isolate the terminal workspace flush. If the save finishes after the reply timing event, use both offsets from `run.late_checkpoint_timing` for the same run instead.

## Web and desktop

With monitoring enabled, Sentry distributions measure milliseconds from direct chat send to RPC acknowledgement (`chat.send_ack`), first rendered text or supported reply card (`chat.first_reply_paint`), latest distinct committed reply painted for a completed run (`chat.last_reply_paint`), and receipt of the completion event (`chat.completion_received`). These are independent distributions. Do not subtract their percentiles.

Paint is estimated with two animation frames after React commits. It does not guarantee the user saw a message or that embedded media finished loading. Only runs matched after send acknowledgement are tracked. A hidden tab clears outstanding samples. Switching threads, missed events, replies rendered before acknowledgement and silent runs can leave missing measurements. Report sample counts alongside percentiles. No message content or run identifier is passed to the client metric API.
