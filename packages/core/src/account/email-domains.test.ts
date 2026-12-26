import { expect, it } from "vitest";
import { filterDisposableDomains } from "./email-domains.js";

it("excludes protected providers and relays even from a flagged list without exempting lookalikes", () => {
  expect(
    filterDisposableDomains([
      "Gmail.com",
      "hotmail.co.uk",
      "privaterelay.appleid.com",
      "duck.com",
      "simplelogin.com",
      "family.mozmail.com",
      "notmozmail.com",
      "notgmail.com",
      "gmail.com.example.test",
      "mailinator.com",
    ]),
  ).toEqual(["notmozmail.com", "notgmail.com", "gmail.com.example.test", "mailinator.com"]);
});
