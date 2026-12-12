# Example texted-code relay

A small relay for trying [texted codes](../../docs/texted-codes.md) end to end without a phone.
Instead of reading your messages, it reads texts you add with `node relay.ts text`, so use it only
for trying the feature. It needs Node 24 or newer and nothing else.

## Pair it

1. In Rakazo, turn on **Texted codes** in Settings → Labs.
2. In Settings → Vault → Texted codes, choose **Pair** and copy the pairing string.
3. Run this with the address you open Rakazo at, and paste the string when asked:

   ```sh
   cd examples/texted-code-relay
   node relay.ts pair http://localhost:5173
   ```

   It is saved in `relay.json`, readable only by you. Pairing again in Rakazo replaces it, and
   **Disconnect** there ends it.

## Run it

```sh
node relay.ts serve
```

It asks Rakazo which code cards are waiting (each answer is signed by your Rakazo, and an answer
it can't check is ignored), and prints a line when that changes. Settings shows the relay as
connected.

## Send a code

Save a login for a site that texts a code, and ask a bot to sign in. When its code card appears,
add the text in a second terminal: name the sender, then paste the text and press Ctrl-D. The text
is read in rather than typed on the command line, so the code stays out of the shell's history.

```sh
node relay.ts text ExampleBank
Your sign-in code is 482913
```

The relay prints what happened, never the code:

- `offered`: the card asks "Use texts from ExampleBank for …?". **Use** types it and remembers the
  sender for that site, so its next code is typed on its own.
- `filled`: the card was answered and the bot goes on.
- `refused (…)`: why the code was not used, for example `adjacency` when the bot did more than sign
  in before asking.

A text in the WebOTP form is typed only on the site it names:

```text
Your code is 482913

@login.example.com #482913
```

A text that mentions a payment, a transfer or an account change stays on the relay, which prints
`kept for you to read`: the card waits for you. A warning not to share or transfer the code doesn't
count.

## What a real relay adds

- It reads the device's own messages, and keeps the pairing keys in the system's keychain.
- It runs as its own user, so other programs can't read its files or memory.
- It remembers which texts it has sent across restarts.
