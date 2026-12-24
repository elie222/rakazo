export const commonEmailDomains: readonly string[] = [
  "gmail.com",
  "icloud.com",
  "outlook.com",
  "hotmail.com",
  "yahoo.com",
  "proton.me",
  "protonmail.com",
  "qq.com",
  "163.com",
  "126.com",
  "live.com",
  "me.com",
  "msn.com",
  "aol.com",
  "googlemail.com",
  "foxmail.com",
  "ymail.com",
  "gmx.com",
  "mail.com",
  "email.com",
];

const protectedDomains = new Set([
  ...commonEmailDomains,
  "mac.com",
  "pm.me",
  "protonmail.ch",
  "fastmail.com",
  "fastmail.fm",
  "hey.com",
  "tuta.com",
  "tutanota.com",
  "zoho.com",
  "zohomail.com",
  "gmx.de",
  "gmx.net",
  "web.de",
  "hotmail.co.uk",
  "hotmail.fr",
  "hotmail.de",
  "hotmail.it",
  "hotmail.es",
  "outlook.co.uk",
  "live.co.uk",
  "yahoo.co.uk",
  "yahoo.co.jp",
  "yahoo.com.br",
  "yahoo.ca",
  "yahoo.fr",
  "yahoo.de",
  "yahoo.it",
  "yahoo.es",
  "yahoo.com.au",
  "yandex.com",
  "yandex.ru",
  "ya.ru",
  "mail.ru",
  "inbox.ru",
  "bk.ru",
  "list.ru",
  "naver.com",
  "daum.net",
  "hanmail.net",
  "sina.com",
  "yeah.net",
  "rediffmail.com",
  "comcast.net",
  "att.net",
  "verizon.net",
]);

// Relay users can have their own subdomains.
const privacyRelays = [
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
  "simplelogin.io",
  "relay.firefox.com",
];

/** Apply the same exclusions when refreshing the snapshot and loading it at signup. */
export function filterDisposableDomains(domains: string[]): string[] {
  return domains.filter((domain) => {
    const name = domain.toLowerCase();
    return (
      !protectedDomains.has(name) &&
      !privacyRelays.some((relay) => name === relay || name.endsWith(`.${relay}`))
    );
  });
}
