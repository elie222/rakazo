# Memory

Bots remember what matters between conversations, and you can read, download or delete anything they
keep.

## What a bot remembers

Each bot writes notes as it works: your preferences, facts about the job, what it tried. Its notes are
indexed in a file called `MEMORY.md`.

You can also just tell it: "remember that invoices go to the finance folder".

A bot keeps its notes short, one fact per line. When something changes, it rewrites the old note
instead of adding a second one, and it deletes notes that no longer hold. Ended notes stay in a
memory archive outside everyday memory, which the bot can look up when you ask about past
arrangements.

By default a bot can save 16,000 characters per memory document. It aims to include
4,000 characters from each memory index in a turn. It keeps the opening notes, selects
entries that match the request and favors recent entries when matches tie. Handwritten
lines without a saved date stay visible subject to the overall prompt size limit. For
existing self-hosted installations an explicit `RAKAZO_BOT_MEMORY_MAX_KB` still sets
both limits in kilobytes. Existing notes stay stored even if a limit is lowered.
The bot can still make edits that keep the same size or shrink the document. Further
growth requires making room first. The default overall memory prompt cap is 32 KiB.

The bot uses `recall_memory` to look up saved facts outside the current selection.
It can choose several search terms. Keyword lookup works without any extra setup.
[Optional embeddings](./self-host-models.md#optional-memory-embeddings) combine
matches by meaning with keyword hits. An external memory provider can add its own results.
For past arrangements the same tool reads the archive separately. Searching the original
messages is a different operation with its own access controls. A changing note or an
entry moving to the archive does not change the system instructions or the list of tools.

To see what a bot remembers, click its name at the top of the chat and open **Memory**. Each note can
be edited, downloaded or deleted. In the mobile app, the notes are in the bot's chat settings, where
you can edit or delete them.

## Shared memory

Some things every bot should know, such as your name, your company, or how you like reports
written. Those go in **Shared memory**: every bot in the [space](./spaces.md) reads these notes and
keeps them up to date.

Find it in **Settings → Memory**, on the web, desktop and mobile apps.

## Memory providers

Optionally, connect a memory service so bots can also recall facts by meaning, not just by reading
their notes. In **Settings → Memory**, choose **Connect memory provider**:

- **Supermemory**: its cloud service, or your own instance. Bots can forget a memory by id, but
  only one they can recall: their own, or the Space's shared memory with the Shared scope.
- **Serenity**: choose **Recall and write**, or **Recall only** to keep it read-only.
- **Honcho**: saves and recalls facts using Rakazo’s own peers. Optionally, enter a workspace
  and **User peer** to also recall what Honcho already knows about you. That existing peer stays
  read-only; Rakazo writes new facts to its own peers in the same workspace.
- **Hindsight**: its cloud service, or your own server. Each bot keeps its own memory; with the
  Shared scope, bots also share one memory for the Space, including learned direct-chat turns.
  **Learn from conversations** sends bounded excerpts of messages and replies from direct chats,
  group chats and messages between bots. By default, each finished turn is sent as its own document,
  which also works with banks that disable document text storage. Explicitly saved facts go
  straight to memory. Attachments, approval cards and raw tool results stay out of these
  submissions.

  In **Settings → Memory → Edit → Advanced**, enable **Use Sessions** to keep messages in Hindsight
  and extract memories in batches. [Sessions](https://hindsight.ai/oss/developer/sessions) needs
  document text storage for extraction. If the endpoint returns 404 or 405, Rakazo falls back to
  per-turn saves.

  **Live thoughts** is optional with **Use Sessions**. In the bot owner’s direct chat,
  Rakazo sends the request to the bot’s own bank as the turn starts, followed by the names
  and outcomes of up to 32 completed tools. The session keeps them even if the run stops.
  Live updates skip resumed runs and scripts. They exclude arguments, images, credential
  tools, meeting transcripts and script inspections. **Include tool excerpts** separately
  allows up to 1,200 characters of text per result. Rakazo masks known secrets and
  credential fields before clipping, but excerpts can still contain private information.

  The Pi runtime adds available suggestions as untrusted memory after a tool batch.
  It never waits for a suggestion and ignores suggestions from earlier requests. **Recall automatically** controls the separate initial search.
  Live thoughts defaults to on with Sessions. Tool excerpts default to off. Other runtimes continue to use ordinary conversation saves.

  Finished turns are delivered right after a reply commits, with Graphile Worker backing up failed
  deliveries up to 16 times. Clearing the chat, changing its memory scope, switching between
  per-turn and session storage, or replacing the connection stops pending retries. If the provider
  refuses credentials, retries stop.

  Clearing a chat deletes its sessions and documents from both banks. Deleting a bot with its
  memories deletes its own bank, including saved facts, and removes its retained chats from the
  shared bank, including groups it left. Facts it saved to the shared bank and other bots' copies
  remain.
  Cleanup retries are tied to the original connection. A network outage, a late extraction or
  changing the connection before cleanup finishes can leave stale data. Disconnecting does not
  erase the old service. Bots can't forget an individual Hindsight fact.

  To let bots read memories another app keeps in the same Hindsight, list its banks
  under **Recall from banks**. Bots read those banks only through explicit recall and never write
  to them. Names beginning with `rakazo-` are reserved for Space isolation and cannot be imported.
  With **Isolated** scope, Hindsight reflection answers questions using only the bot's bank. With
  **Shared** scope, bots can also recall facts from the Space bank. Reflection queries both banks
  in parallel and combines the available answers, so it can make two synthesis requests.
  Summaries of long chats stay in Rakazo: Hindsight learns from the conversation itself, not from
  summaries of it.
- **Caura**: enter the server base URL (without `/api/v1`) and a tenant API key that can
  act for multiple agents. Use a dedicated tenant. Each bot has a private Caura identity.
  Shared bots also read from and write new facts to one identity for the Space. Caura
  attributes shared writes to that identity. Chat history and summaries stay in Rakazo.
  Remove saved facts in Caura. Disconnecting leaves them there.
- **Mnemoverse**: its cloud service only; enter an API key. Rakazo saves explicit facts in a
  domain per bot. With the Shared scope a fact is saved to one domain for the Space instead, which
  bots recall together with their own; Isolated bots never see it. Bots can forget a memory by id,
  but only one in a domain they can recall from, not the rest of your Mnemoverse account. A fact over 10,000 characters is not saved.
  Summaries of long chats stay in Rakazo.
- **Mnemosyne**: your own server only; enter its MCP endpoint and, when it needs one, a bearer token.
  Each bot keeps its own bank; with the Shared scope, bots also share one bank for the Space.
  Bots can forget a memory by id, but only in a bank they write to. To let bots read banks another
  app keeps on the same server, list them under **Recall from banks**; bots read those only through
  explicit recall and never write to them. Names beginning with `rakazo-` are reserved. A server
  on this machine or a private network needs `MCP_ALLOW_PRIVATE_ENDPOINT=true` on the API and
  worker, and one outside this machine needs HTTPS. Banks organize memories but do not protect them: anyone with the
  token can read every bank, so give each Space that needs isolation its own Mnemosyne
  instance with separate storage. Separate tokens on one instance do not isolate banks unless the
  deployment enforces it.
  Summaries of long chats stay in Rakazo.

Deleting a bot with its memories, its space or your account also deletes the facts that bot saved to
its own memory in Supermemory, Hindsight or Mnemoverse. Facts saved to the space's shared memory stay
there, because other bots may use them. Honcho, Serenity and Caura keep everything a deleted bot
saved: remove it with the provider.

For Caura and Honcho, **Send new durable notes for search** is off by default.
When enabled, a bot with permission to save external memories also sends newly saved
single-line notes to a separate search index for that bot, including notes it writes
to shared memory. Private member chats, temporary notes and earlier notes are skipped.
Search uses matches only to rank notes the bot can still read. A failed upload does
not undo the local save or retry later. Editing or deleting a note in Rakazo leaves
the old copy with the provider. Remove those copies directly with the provider.

To change a connected provider's settings, choose **Edit**. You only need to enter the key again
when you change where it connects or what it can read.

Once connected, **Default scope** decides what bots share in the provider:

- **Isolated**: each bot recalls only what it saved. This is the default.
- **Shared**: bots in the space recall from one pool.

Each bot's settings also gain a **Memory scope** under **Advanced**, so one bot can differ from the
default.

### Knowledge provenance (version 1)

Learning and instruction authority are separate. A bot may learn from people, other bots and
outside-derived replies in a conversation it can access. That knowledge stays in the receiving
Space's private or deliberately shared memory. Learning does not grant access to another Space.

The source policy is deliberately conservative:

- Every bot message, old reply, summary and recalled memory is derived data. Reusing it never
  certifies that its source was clean or makes it an owner instruction.
- Conversation learning preserves speakers' names, and recall keeps provider attribution when
  available. These identify sources; they do not grant authority or certify factual correctness.
- Semantic recall and reflection remain derived even when the bank belongs to the same bot or
  the provider omits its optional outside-bank attribution.
- Automatic recall includes only bot-owned and deliberately shared Space banks. Imported banks require explicit recall and its fresh-input action protections.
- Stored history and automatic recall do not change current owner permissions. Fresh outside
  input, including explicit semantic recall and reflection, keeps existing action protections.

There is no per-run clean flag or ancestry graph. This avoids both claiming that old replies can
attest a clean source and making ordinary work wait on provenance bookkeeping. Cross-bot learning
remains enabled, and sharing knowledge never bypasses the receiving Space's access checks.

## Open work

Separate from memory, each bot keeps a short list of **Open work**: things it has started and not
finished. It is in the bot's settings. You can add items for it, or mark them complete.

With daily check-ins on, an item nobody touches for 14 days is set aside automatically. Set-aside
items wait behind **Show more**, where you can reopen them, and the bot can still read them.

## Memory across spaces

Memory never crosses [spaces](./spaces.md). A bot in one space can't read notes from another.
