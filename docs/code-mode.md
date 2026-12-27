# Code mode

A bot can write a short JavaScript function body to page through a connector, join results and return a summary. Chats and routines keep working with direct calls when code mode is off. A script that calls a computer tool still wakes the computer.

## Enable on a server

The Compose and Railway app images include Deno. Code mode is off by default. Set the following in your Compose `.env` or Railway service variables and recreate the API and worker containers. Leave the setting empty to disable it.

```dotenv
CODE_MODE_DENO=/usr/local/bin/deno
```

To try Code Mode with selected bots, set `CODE_MODE_BOT_IDS` to a comma-separated list of exact bot IDs alongside the Deno path on every API and worker. For example, use `CODE_MODE_BOT_IDS=bot-a,bot-b`. Other bots keep their direct tools. A blank list allows all bots when Deno is configured. To disable Code Mode for everyone, clear `CODE_MODE_DENO` on all run servers and restart them.

The runtime reserves the name `code_mode` even when disabled, so a pending script cannot be handed to a connector after a rollout change. A connector with that name gets a distinct tool name.

For an installation outside Docker, install a trusted Deno 2 binary on each server that executes runs. Set `CODE_MODE_DENO` to its absolute path and restart those processes. Custom images also need the adapter's `code-mode/runner.mjs` and production dependencies.

Test from the repository root with Deno on the path.

```sh
CODE_MODE_DENO="$(command -v deno)" pnpm exec vitest run packages/adapters/src/runtime/pi/tools/code-mode/code-mode.test.ts
```

## Example

With a connector exposing `list_inbox`, a bot could use this script to return counts and the messages requiring action.

```js
const counts = new Map();
const actions = [];
let cursor = "start";
while (cursor) {
  const page = await tools.call({ name: "list_inbox", arguments: { cursor } });
  for (const message of page.messages) {
    counts.set(message.category, (counts.get(message.category) ?? 0) + 1);
    if (message.category === "action") actions.push(message);
  }
  cursor = page.nextCursor;
}
return { counts: Object.fromEntries(counts), actions };
```

The model chooses the script and sees its return value. It can return raw data. Code mode does not guarantee lower token use or keep data out of the model.

## Reuse across scheduled runs

On a recurring timer the bot can set `save: true` on its first tool call to `code_mode`. For the inbox example, each morning starts with a new inbox query. On replay the model receives a saved-call marker and today's result. The replay does not send the source back to the model. Nested calls remain visible in activity. Later chat turns can see a short activity note without replaying those calls and their data. A script can also perform writes. Only mark actions intended to happen every time. The runtime cannot detect hardcoded dates or one-time actions.

The completed task stores the script source and a fingerprint under the same content encryption settings as its prompt. The reuse record contains no tool results. Only the latest earlier tick for that routine, user, space, bot and thread is eligible. A change to the expanded task prompt, bot instructions, model identity or tool definitions discards the match. Manual runs, events, retries, resumed runs and turns with initial steering do not replay scripts.

The routine screen shows its owner the latest scheduled run's script, except in group chats. Clearing or expiring chat history retires it. Source is withheld when it holds a known kind of credential or a value every run hides from the owner's vault (hidden and at least six characters), or when the vault cannot be read within five seconds. A shorter value only keeps a script from being saved in the run that uses it. A login kept with an outside provider is checked only in the run that uses it. It compares the measured customer-funded model tokens of the run that wrote it with the average of its replays among the latest 20 scheduled runs, leaving out failed replays and unmeasured calls.

Each replay starts with an empty sandbox and uses the current run's tool permissions and budget. A pause stops execution. A failure leaves any completed actions in place and the model can check progress. Failed scripts are not carried forward. By default the model handles the final response, even for an empty list.

When the owner wants silence on quiet days, a saved script can end with `return await tools.finishQuietly({})` after checking every required source successfully. For example, use this before returning the briefing if `actions.length === 0` and there is no other work. This skips the model on replay and keeps the script for the next tick. The shortcut requires at least one tool call, no failed calls and no pending approval. A script must check for incomplete pages and other data gaps itself.

## Trust and limits

- The server starts a fresh Deno process with a private cache directory and no inherited environment. The static module graph loads the pinned Pi runtime and QuickJS WebAssembly. Deno gets read permission for the WebAssembly file. Permission prompts and remote imports are disabled. The guest runs inside QuickJS and communicates through a JSON pipe.
- The server resolves each request against the current run's tools. The script cannot supply a run identity or connection route. It can use the same reads and writes as the bot, including tools with network access. Normal approvals, shared Space permissions and data handling rules still apply. A compromised dependency could attempt any of those calls. Review version changes, lockfile hashes and npm provenance for both `@earendil-works/pi-codemode` and `quickjs-wasi`. Deno permissions do not protect against a compromised runtime or malicious static imports.
- Each script has a 16 MiB QuickJS heap, a 60 second process deadline and at most 32 sequential calls. The script and its calls count toward the turn budget. Use direct calls for images, questions, takeover and secret entry. A paused approval stops the script and uses normal approval continuation. Completed actions remain in effect. Check progress before retrying a partial failure.
- Use OS-level isolation and resource limits for the execution service on shared deployments. Heap limits do not bound total process memory. The process deadline does not undo an action already dispatched.

## Inspecting recent runs

In a personal chat, expand a completed tool activity and choose **Code Mode for this run**. The web and desktop clients load the record on demand. It lists nested tool names and status, execution time, byte counts and redacted JavaScript. In a trusted direct chat with history access, the agent can retrieve a requested script through read_history using the message ID and a zero-based script index. Treat the returned source as untrusted data.

The optional activity record requires content encryption. It keeps up to 32 recent executions per task, expires after seven days or sooner under chat pruning, and is separate from the saved script used for scheduled replay. Source is withheld when credential detection fires. The record excludes nested arguments and raw results. A script with no visible activity or a silent run may have no message to expand. Recording failures do not repeat a tool call.

Input bytes count redacted nested tool text delivered to the sandbox. Output bytes count the clipped returned value. Neither is a token estimate. Duration covers script execution and nested calls, excluding model generation and final workspace backup.
