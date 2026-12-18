# Benny local reproduction observer

This opt-in example watches one team conversation for a bot's delivered triage replies. It can run a fixed local check after the chat provider independently confirms a matching verdict. It has no posting, ticketing, source editing, or pull request operations. Starting Rakazo does not start the example.

Run the offline scenarios with Node 24 from the repository root.

```sh
node --test examples/benny/coordinator.test.mjs
```

## Connecting a lab

The host owns credentials, the read-only database context, a provider-specific thread reader and the fixture runner. Supply these directly to the example. Keep the journal outside the checkout in a private directory. Use a single local disk shared by observers on one machine.

```js
import { digest, openJournal } from "./coordinator.mjs";
import { observe } from "./observe.mjs";
import { discoverReplies } from "./rakazo.mjs";

export async function watchLab(host, signal) {
  const journal = openJournal(host.journalPath);
  const config = host.config;
  try {
    await observe({
      journal,
      signal,
      scope: [config.provider, config.workspaceId, host.channel],
      subscribe: (wake) => host.realtime.subscribe(host.threadTopic, wake),
      discover: () => discoverReplies(host.prisma, config),
      readThread: (root) => host.readThread(root),
      fixtures: new Map([
        [
          digest(host.approvedText),
          {
            verdict: "[benny:bug]",
            reproduce: () => host.runOfflineFixture(),
          },
        ],
      ]),
      onResult: (state, key) => host.record(state, key),
    });
  } finally {
    journal.close();
  }
}
```

- Set `config` to the selected `provider`, `workspaceId`, `botId`, Rakazo external conversation row ID (`conversationId`), authorized `senderId`, a nonempty report `prefix` and a fixed `since` Date. Supply synchronous `isRoot(eventId, root)` and `lane(root)` functions to check the original inbound handle and reconstruct the exact outbound thread ID. The channel and thread topic must belong to that conversation. Use a bounded lab window of at most 100 mentions by the selected sender.
- Use Rakazo's realtime fanout for the selected conversation's thread topic. Signals only wake the observer. On startup and reconnect it reads durable records. Missing receipts and temporary read failures retry with backoff. A five-minute catch-up covers missed signals. Abort the signal for graceful shutdown. An active fixture can finish.
- Have `readThread` authenticate the installation, verify the selected channel and read every page directly from the provider, including the bot's own replies. Return `{ complete, root, author, text, changed, replies }` with each reply shaped as `{ root, receipt, text, trusted, changed }`. Normalize the sender and bot mention exactly as at intake. Only mark the installed bot's own unchanged reply trusted. Flag edits, deleted content or unexpected attachments. Throw on temporary read errors.
- For exact approval, use a `Map` keyed by `digest(reportText)`. Run each fixture with a hard timeout under five minutes, an isolated environment, and no chat credentials. Verify the captured evidence locally and return `{ verified: true, sha256 }` with the lowercase digest of the retained proof. The coordinator checks the digest format and trusts the fixture to perform the actual review.

### Approving fixture rules

To approve a bounded family of report texts for a fixed local fixture, pass an array as `fixtures`.

```js
const fixtures = [
  {
    matches: (text) => host.matchesApprovedFareReport(text),
    verdict: "[benny:bug]",
    reproduce: () => host.runOfflineFixture(),
  },
];
```

Define `matches(text)` in trusted host code as a pure, synchronous function that returns a boolean. Set `verdict` to `[benny:bug]` or `[benny:performance]`. The coordinator calls `reproduce()` with zero arguments.

The coordinator verifies the provider thread and claims the report before it evaluates rules. Exactly one rule must match across both verdicts. That rule's verdict must equal the delivered reply. Invalid rules, thrown errors, and results other than booleans put the report on hold.

## Decisions and recovery

Only a single accepted team reply from a completed messaging run qualifies. The complete provider thread must contain the same human report and exactly that bot reply. The exact marker `[benny:other]` stops. A matching `[benny:bug]` or `[benny:performance]` can dispatch a preselected fixture. Additional messages, ownership claims, ambiguous evidence, and reports without an approved fixture hold for review. The observer reads the thread again before recording success.

The SQLite journal binds the provider, workspace, channel and parent to the sender, report, verdict and receipt using hashes. Changed bindings conflict. Terminal decisions survive restart. A crashed observer's five-minute claim can expire and another process can repeat local computation. Only the current claim can save a result. Keep fixtures safe to repeat. A hold requires review and never automatically dispatches again.

This example starts after triage. It assumes an existing bot reply, a trusted local fixture catalog and no external candidate fixes. It does not install a triage routine, infer arbitrary reproduction steps or provide a distributed worker service.
