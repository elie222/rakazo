import { writeFile } from "node:fs/promises";

// Check the diff and upstream licenses before committing a refreshed snapshot.
const sources = [
  "disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf",
  "disposable/disposable-email-domains/master/domains.txt",
  "7c/fakefilter/main/txt/data.txt",
];
const counts = new Map();
for (const source of sources) {
  const response = await fetch(`https://raw.githubusercontent.com/${source}`);
  if (!response.ok) throw new Error(`${source}: HTTP ${response.status}`);
  const domains = new Set(
    (await response.text())
      .toLowerCase()
      .split(/\r?\n/)
      .filter((domain) => /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain)),
  );
  if (!domains.has("mailinator.com")) throw new Error(`Unexpected list from ${source}`);
  for (const domain of domains) counts.set(domain, (counts.get(domain) ?? 0) + 1);
}
// Forwarding aliases keep delivering to a private inbox.
for (const relay of [
  "privaterelay.appleid.com",
  "duck.com",
  "mozmail.com",
  "simplelogin.com",
  "simplelogin.co",
  "simplelogin.fr",
  "slmail.me",
  "aleeas.com",
  "passmail.net",
  "passinbox.com",
  "passfwd.com",
  "addy.io",
  "anonaddy.me",
  "anonaddy.com",
])
  counts.delete(relay);
const domains = [...counts.keys()].filter((domain) => counts.get(domain) >= 2).sort();
await writeFile(
  new URL("../packages/auth/src/signup/disposable-domains.json", import.meta.url),
  `${JSON.stringify(domains, null, 2)}\n`,
);
