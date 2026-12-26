# Approvals

Decide how much a bot can do without asking you first.

## How approvals work

The model has one rule set across chats, routines, and linked chat apps:

1. **Read/local vs consequential**: pure reads and read-only shell commands (`ls`, `cat`, `grep`, `git status`, etc.) and pure DOM `browser_run` scripts run freely; actions that change external state, send messages, run destructive/network/mutating shell commands (`rm`, `curl`, `git push`, package installs, scripts), run on your computer, cost money, or change standing instructions are consequential. Writing a file into git's config or hooks (`.git/config`, `.git/hooks/`, `~/.gitconfig`) is consequential too, because those files name programs that later git commands run; read-only shell commands also run with git's file-system monitor program switched off. Catastrophic shell commands (`rm -rf /`, `mkfs`, fork bombs) are always blocked. Opening a URL with `web_fetch` or `browser_navigate` also counts because the address can contain private data.
2. **Saved rules resolve first**: `Block` > `Ask` > `Always allow` > default. For batch calls, the strictest action wins; for URL-sending tools, a site rule beats a tool rule; for shell commands, a command rule (such as `Shell · git push`) beats a tool rule. Broad shell wrappers (`bash`, `sh`, `python`, `node`, `sudo`) cannot be saved as standing `Always allow` command rules. An `Always allow` command rule covers the bot's own computer only; the same command on your computer still asks.
3. **Mode decides the rest**:
   - **Ask**: asks you before any consequential action not covered by **Always allow**.
   - **Auto**: an approval model checks consequential actions against what you asked for; actions that fit run automatically, off-task or unexpected ones ask you.
   - **Never ask**: every action runs without waiting. Only **Block** rules, your spending limit, and suggested rule changes stop one.
4. **Per-transaction exceptions**: only payments/checkout clicks, saved card or asking-login fills, policy changes (`suggest_approval_rule`), and dynamic MCP continuations (`resume`) ask every time in **Ask** and **Auto** without **Always allow**.

Connector reads with arguments count as consequential because even a lookup sends data to the service. Tool discovery and reads without arguments can run automatically.

Creating a routine or editing its instructions or events uses the same approval flow. Changing only the time or pausing the routine normally runs without asking. When the routine runs, its actions still follow your current rules.

## Choose a mode

Open **Settings → Approvals** and pick a **Mode**:

- **Ask**: asks before consequential actions unless you saved an **Always allow** rule.
- **Auto**: lets your **Approval model** (set in **Settings → Models**, see [Models](./models.md)) pass on-task consequential actions and ask on off-task ones. Falls back to asking if no approval model is configured.
- **Never ask**: runs everything without asking, subject only to **Block** rules, your spending limit, and suggested rule changes.
- **When you're away** (shown in **Auto** and **Never ask**): sets a separate, equal-or-stricter mode for routines, webhooks, and messages from others. Switching from **Ask** or **Auto** to **Never ask** keeps your stricter away mode until you explicitly change it.

> [!TIP]
> Start with **Ask** or **Auto**. As you approve the same action again and again, choose
> **Always allow** on the card and the bot stops asking for that one.

## Approval cards

When a bot needs a yes, it posts a card in the chat showing exactly what it wants to do:

- **Allow once**: just this time.
- **Always allow this tool**, or **Always allow** a site: stop asking for it.
- **Deny**: the bot doesn't do it and carries on.

Cards never block the chat. Keep talking to the bot, and answer the card whenever you're ready. You
get a notification when a bot is waiting on you, if notifications are on in the bot's settings.

An approval card from a run nobody is watching, such as a routine, a webhook or another bot's
message, expires after 30 minutes by default. The bot doesn't do that action and says so in its
reply. `UNATTENDED_APPROVAL_EXPIRE_AFTER_MS` changes that window for the whole deployment (see
[configuration](./self-host-configuration.md)); a card from a chat someone is in stays open until answered.

## Allow and Block lists

Every **Always allow** choice is saved in **Settings → Approvals**. Switch any entry between
**Allow** and **Block**, or **Remove** it. A blocked action is refused without a card, in every
mode. **Preview** shows what would happen for a given tool before you change anything.

You can also ask a bot in chat, for example "stop asking me every time before you run a command".
The bot posts a card with the rule it would save, the rule there now and where it applies; nothing
changes until you choose **Apply now**. It can suggest allowing, asking first, blocking, or
removing your rule for one tool or one site. In **Never ask** only a block takes effect, so there
it only suggests adding or removing a block.

To trust one bot more or less than the others, open its settings and add **Approval rules** there, for
a tool, a shell command or **Every site**. A new rule starts as **Ask**. **Every site** starts as **Allow**.
**Ask** or **Block** covers sites the bot fetches, visits, pays or starts to watch. **Allow** lets it
fetch and visit pages even when your own rules ask about every
site. These rules are yours alone, even on a bot you share, and add to the ones in **Settings →
Approvals**. A block in either place wins, then the rule for the more specific target, then the bot's
own rule for the same target. Allowing a built-in tool for one bot does not allow a connected app's action with the
same name. A site you chose to be asked about still asks, and a paid request to a site still asks
when your rules in **Settings → Approvals** would. Duplicating a bot copies your rules for it; a bot
it creates gets only the ones that ask or block.

To stop one bot from ever using a tool, open the bot's settings, expand **Advanced**, and use
**Disable a tool** under **Tools**.

## What always asks

In **Auto** and **Ask**, these ask every time, and **Always allow** doesn't skip them:

- A payment or checkout submission, and a saved card or asking-vault login the bot fills in.
- A suggested approval rule change (this also asks in **Never ask**).
- A dynamic MCP continuation (`resume`) that confirms an arbitrary next action.

## Spending limit

Once a bot can pay, with a card in the Vault or a connected wallet, **Settings → Approvals** also
shows a **Spending limit**: an amount, in US dollars, euros, pounds or shekels, that resets every
day, week or month, or never. Days and months follow your timezone; weeks start on Monday. It
covers every bot and space on your account, and only you can change it.

Every payment counts against it, in every mode: a checkout's pay button at the total the page shows,
or the amount the button names if that is more, and a wallet purchase at its exact amount. A pay
button counts when the bot's page browser recognizes it as paying, the same presses that ask in
**Ask** and **Auto**; on a computer without the page browser, nothing is recognized, so only wallet
purchases count. A payment that would go over the limit is refused before anyone is asked, and the
bot tells you. While a limit is set, a checkout whose total can't be read, or is in another
currency, is refused too. A wallet purchase that is denied, expires or fails stops counting, and so
does a press the page refused because it changed. A press that went through still counts if the
shop later declines it.

Choosing a payment method on a tab or radio option does not ask. A button that submits a form or
says **Place order** still asks, even when it is marked as a tab or radio option.

Below the limit, **Recent payments** lists the latest payments that count, with the site, the bot,
when and how much, whether or not a limit is set.

A page in another dollar or pound currency is counted as if it were in US dollars or pounds. That
is more than it costs for nearly all of them; a Cayman Islands dollar is worth a little more than a
US dollar, so a price in it counts a little less. A saved card pays whatever the shop charges, so
the limit relies on the total the page shows; only a wallet's single-use card holds the shop to the
approved amount.

## Per space

Approval settings are account defaults that every [space](./spaces.md) follows. To give one space
different rules, open its settings and choose **Customize** next to **Approvals**.

## Organization policies

Owners and admins can turn off **Allow Never ask mode** or **Allow permanent approvals** in
**Settings → Organization → Policies**. In that organization's spaces, a saved Never ask mode
then acts as Ask, or saved Always allow rules stop applying, respectively. Turn off both to prevent
either shortcut. Auto review, Ask and Block rules still apply. Personal settings stay intact for
other organizations. Changes apply to subsequent tool checks, including in routines, and do not
interrupt actions already underway.
