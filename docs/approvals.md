# Approvals

Decide how much a bot can do without asking you first.

## Choose a mode

Open **Settings → Approvals** and pick a **Mode**:

- **Ask**: the bot asks before any action that changes something, costs money or sends something
  out, such as sending an email or editing a document, and before reading a site you didn't name.
  Other reading doesn't ask.
- **Auto**: an approval model checks those actions against what you asked for. Actions that fit go
  ahead; the bot asks when one is off-task, or can't be undone and you didn't ask for it. Once the
  bot has read a page, an email, a file or another bot's message, the model also checks memory and
  skill saves, routines, setting changes, and anything on the bot's own computer that could send
  data out: commands, typing into a page or app, and opening a site you didn't name. It never
  treats that text as your request, and asks when an action would send your data somewhere you
  didn't point to.
- **Never ask**: every action runs without waiting. Only Block rules and your spending limit stop
  one.

The mode works the same in a routine and in a chat app you linked as in the app itself.

**Auto** needs an **Approval model**, set in **Settings → Models**. See [Models](./models.md).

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

To stop one bot from ever using a tool, open the bot's settings, expand **Advanced**, and use
**Disable a tool** under **Tools**.

## What always asks

In **Auto** and **Ask**, these always show a card, and **Always allow** doesn't skip it:

- Changing a bot's instructions, and accepting another owner's bot connection.
- A routine that watches a command or a site.
- A payment, and a saved login or card the bot fills in.
- The first use of your own computer in a space, and of each app on it.

**Never ask** runs all of them. The exceptions are a payment while **Confirm payments with a passkey**
is on, which still asks, and accepting another owner's bot connection, which it refuses when someone
else started the run or outside content entered it.

## Spending limit

Once a bot can pay, with a card in the Vault or a connected wallet, **Settings → Approvals** also
shows a **Spending limit**: an amount, in US dollars, euros, pounds or shekels, that resets every
day, week or month, or never. Days and months follow your timezone; weeks start on Monday. It
covers every bot and space on your account, and only you can change it.

Every payment counts against it, in every mode: a checkout's pay button at the total the page shows,
or the amount the button names if that is more, and a wallet purchase at its exact amount. A pay button counts when the bot's page browser recognizes
it as paying, the same presses that ask in **Ask** and **Auto**; on a computer without the page browser, nothing is
recognized, so only wallet purchases count. A payment that would go over the limit is refused before
anyone is asked, and the bot tells you. While a limit is set, a checkout whose total can't be read, or
is in another currency, is refused too. A wallet purchase that is denied, expires or fails stops
counting, and so does a press the page refused because it changed. A press that went through still
counts if the shop later declines it.

Choosing a payment method on a tab or radio option does not ask. A button that submits a form or
says **Place order** still asks, even when it is marked as a tab or radio option.

Below the limit, **Recent payments** lists the latest payments that count, with the site, the bot,
when and how much, whether or not a limit is set.

A page in another dollar or pound currency is counted as if it were in US dollars or pounds. That
is more than it costs for nearly all of them; a Cayman Islands dollar is worth a little more than a US
dollar, so a price in it counts a little less. A saved card pays whatever the shop charges, so the limit relies on
the total the page shows; only a wallet's single-use card holds the shop to the approved amount.

## Confirm payments with a passkey

Once a bot can pay, **Settings → Approvals** also offers **Confirm payments with a passkey**, if you've
added a passkey to your account. With it on, allowing a payment card (a checkout's pay button, or a
saved card the bot types in) also asks for your passkey or security key, in every mode. The server
checks the passkey for that one card, and each check works once, so it can't approve another payment.

- Only the passkeys you had when you turned it on count. A passkey added later, even from your own
  signed-in session, can't approve a payment or turn the setting off. To use a new device, turn the
  setting off with an older passkey and on again.
- Turning it on or off asks for your passkey too.
- A chat app, a watch or a voice call can't ask for a passkey, so approve the payment in the web,
  desktop or mobile app.
- A wallet purchase is approved in the wallet itself, so this setting doesn't change it.
- If you lose every passkey that counts, payment cards can't be allowed and the setting can't be
  turned off. You can still deny cards and pay yourself.

## Per space

Approval settings are account defaults that every [space](./spaces.md) follows. To give one space
different rules, open its settings and choose **Customize** next to **Approvals**.
