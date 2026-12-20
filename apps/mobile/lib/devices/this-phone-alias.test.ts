import { expect, it } from "vitest";
import { phoneAliasChange, phoneAliasTarget } from "./this-phone-alias";

const phone = { paired: true, deviceId: "here", grants: [] };
const proof = { deviceId: "here", token: "proof" };

it("offers no editor on an older server or for a different pairing", () => {
  expect(phoneAliasTarget(phone, proof.deviceId)).toBeNull();
  expect(phoneAliasTarget({ ...phone, alias: null }, "other")).toBeNull();
});

it("names and clears the verified pairing without a usage grant", () => {
  const target = phoneAliasTarget({ ...phone, alias: null }, proof.deviceId);
  const named = phoneAliasTarget({ ...phone, alias: "Work" }, proof.deviceId);
  expect(phoneAliasChange(target!, proof, " Work ")).toEqual({
    deviceId: "here",
    deviceToken: "proof",
    expectedAlias: null,
    alias: "Work",
  });
  expect(phoneAliasChange(named!, proof, null)).toEqual({
    deviceId: "here",
    deviceToken: "proof",
    expectedAlias: "Work",
    alias: null,
  });
});

it("refuses to save a draft after the phone pairs again", () => {
  const target = { deviceId: "here", expectedAlias: "Work" };
  const replacement = { deviceId: "replacement", token: "other-proof" };
  expect(() => phoneAliasChange(target, replacement, "Personal")).toThrow();
});
