# Use Meta Muse on Windows

Rakazo can connect an existing Muse account through Beeper Desktop. It runs on one
Windows PC. You can enable either connection or both.

| Connection | What leaves Rakazo                                                 | Where the reply goes                            |
| ---------- | ------------------------------------------------------------------ | ----------------------------------------------- |
| Ask Muse   | The question a bot proposes and you approve                        | Back to that bot, including its model           |
| Muse chat  | The one plain text message you approve in a dedicated private chat | Straight into that chat, without a Rakazo model |

This is an experimental source build. Local tests exercise the connector, approvals,
storage and chat routing with synthetic messages. A real Muse account still needs to
confirm that its Beeper bridge supports writes, send receipts and reply identification.

## Start Rakazo

Use PowerShell 7, Git, Node 24.24 or later in the 24.x line (or Node 26.15.1 or later),
pnpm 12.18.0 and PostgreSQL 17. Run the API, worker, web app and helper as native
Windows processes. The **This computer** option uses Docker, where loopback points inside the
container. Use the native development server for this setup.

1. Start with a [source checkout](../README.md#local-development-source-checkout) that
   includes the Windows helper. To test the draft before merge, fetch
   `pull/11531/head` from the upstream repository into a new local branch.
   Run `pnpm install --frozen-lockfile` and `pnpm db:generate` in the repo root.
2. Use a fresh local development database and a dedicated login for this instance.
   In your secret manager, set `DATABASE_MIGRATION_URL` to the database owner's
   connection string and `DATABASE_URL` to the separate runtime login for the same
   database. Use the same loopback host, port and database name without URL query
   options. The owner needs to create a database and provision the runtime role.
   See [database roles](./self-host-configuration.md#database-roles).
3. Supply independent random values through the same secret manager for
   `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`, `SCREEN_PROXY_SECRET` and
   `SANDBOX_SUPERVISOR_TOKEN`. Use 32 random bytes encoded as hex for each.
   Keep them stable across restarts. Losing the encryption key loses access to saved credentials.
4. In the PowerShell session with these variables, run the following commands.

```powershell
$env:DATA_DIR = Join-Path $env:LOCALAPPDATA 'Rakazo\MuseDev'
$env:RAKAZO_DEV_TAILNET = '0'
$env:SANDBOX_PROVIDER = 'none'
pnpm dev --local-assistant-chat
```

Keep this instance private and single-user. The launcher binds to loopback and
enables private endpoints for **all** MCP connections in this instance.
It creates an empty database for this checkout and keeps it across restarts.
Use the same checkout, database settings, data directory and encryption key each
time. Other checkouts start with their own data. Never attach an older worker
to the assistant database. Older workers can treat direct messages as model input.

Open the printed web address or enter it under **Existing instance** in the
desktop app. For direct chat alone, choose **Continue without a model** during
setup. Ask Muse needs a configured model. A normal server can use Ask if it
allows the helper endpoint. Direct chat requires the Windows launcher option.

## Pair Beeper

Install [Beeper Desktop for Windows](https://www.beeper.com/download) 4.3.250 or
newer. [Connect your personal Muse account](https://help.beeper.com/en_US/quick-references/ai-assistants-in-beeper).
Create two uniquely named side chats in Muse itself, for example **Questions** and
**Private chat**. If you only want one connection, create one chat. Wait for the
chats to appear in Beeper. Side chats imported from WhatsApp and conversations
between different people's Muses are read-only in Beeper. Leave Remote Access off.

Enable the [Beeper Desktop API](https://developers.beeper.com/desktop-api/auth/)
on its default loopback port 23373. Create a local access token that can read
accounts, chats and messages and send messages. The token can grant access beyond
the chosen chats. Paste it only into the helper's hidden prompt.

In a second PowerShell window in the repo root, run

```powershell
pnpm muse setup
pnpm muse run
```

Choose **Both** for the two connections. Select different chats for Ask Muse and
Muse Chat. The helper binds only to 127.0.0.1 and requires an interactive terminal.
Keep Beeper and this window open. Pairing details are encrypted for your Windows
user with DPAPI under `%LOCALAPPDATA%\Rakazo\Muse`. A separate local database
records delivery status and hashes so retries can be recognized after a restart.
It stores no message text. The chat transcript remains in Rakazo and in Muse.

## Connect the two bots

In your personal default space, open **Integrations**, choose **+**, then **MCP server**.
MCP is the protocol Rakazo uses to connect tools. Add each row as a separate personal
server with Streamable HTTP and **Bearer token** authentication. In another terminal,
run the matching copy command and paste the copied value into that server's token field.
Clear the clipboard and any clipboard history afterward.

| Name      | Server URL                                       | Copy command            |
| --------- | ------------------------------------------------ | ----------------------- |
| Ask Muse  | `http://127.0.0.1:23374/rakazo/assistant/ask`    | `pnpm muse copy ask`    |
| Muse Chat | `http://127.0.0.1:23374/rakazo/assistant/direct` | `pnpm muse copy direct` |

Choose one bot you own for each server. Check that the form names only your
personal space. Under **Your apps**, open **Manage MCP servers** to test both.
If a saved server shows **Fix access**, select it, choose one bot and save.
Select the connection again in bot settings after a revision change. If you
used an earlier draft, refresh its tool list and update any tool permissions.

1. Assign **Ask Muse** to a normal bot with a working model. Allow its `ask_assistant`
   tool. Ask that bot to consult Muse with a short, harmless question.
2. Assign **Muse Chat** to a different private bot you own. Keep it out of groups,
   with no other members. Allow `assistant_chat`. In the bot's settings choose **Assistant chat**,
   select the connection and confirm **Connect**. Send plain text from the
   main private chat. No Rakazo model is required. The connection is hidden from
   ordinary model tool discovery.

For every send, check the destination and exact text in the helper, then type
`yes` to send. Any other answer declines. Rakazo checks access again after approval.
If the chat name changes, check the new name before approving again.
For a reply, type `yes` to accept, `no` to wait for a different reply or edit, or
`cancel` to stop. Beeper may omit the reply link or deliver an answer in stages.
Accept an unlinked reply only if you can verify it in the selected chat. If Beeper
omits the delivery status, the helper requires a reply linked to the final message
ID. If the pending ID never resolves or multiple replies match, check the
chat in Beeper. The helper can time out without accepting a reply.

## Stop, retry or disconnect

- Each conversation handles one request at a time, up to 8,000 characters. The
  two-minute helper timeout includes approval. Direct chat excludes attachments,
  quoted replies, voice calls, group chats, side chats and scheduled requests. Use the web or
  desktop client connected to this server. Older clients cannot send direct messages.
- **Stop** cancels the wait. It cannot recall a delivered message. If delivery is
  uncertain, check the selected chat before sending anything new. The helper
  blocks another send for the same operation after dispatch, even after a restart.
  A new message creates a separate operation and can repeat a delivery.
- If a chat disappears, check that the account is connected and the chat is writable.
  The other available connection can still run. Press Ctrl+C to stop the helper
  before pairing again. Changing a destination rotates its token. Copy the new
  token into Rakazo and select the changed connection again in bot settings.
- If the direct connection changes or loses permission, the bot stays disconnected.
  Choose **Use model** explicitly to return to ordinary chat. Direct messages stay
  visible to you. The updated clients exclude them from read-aloud, model history
  and cross-chat retrieval. Keep the client and server on the same version.
- Account exports include the transcript. Protect the archive like the original
  conversation. New exports use version 2 so older readers cannot silently lose
  the private message marker. The updated importer also reads version 1.
- To remove access, stop the helper, run `pnpm muse forget ask` or
  `pnpm muse forget direct`, then remove its server in Rakazo.
  Forgetting the last route clears the saved Beeper token. Revoke it in Beeper too.

Run `pnpm test:muse` for offline tests. For a live check, use disposable side chats
and a harmless unique phrase. Confirm each route delivered exactly once to its
own chat, then decline a send and verify it never appeared. Check a follow-up
after a restart before relying on the connection.
