import { expect, it } from "vitest";
import { indistinguishablePhone, readablePhoneAlias } from "./user-device-client.js";

it.each(["\u200B", "Work\u202EPhone", "Work\u2028Phone"])(
  "rejects an invisible, reordered or multiline alias %j",
  (alias) => {
    expect(readablePhoneAlias(alias)).toBeNull();
  },
);

it("preserves the joiners in a visible phone alias", () => {
  expect(readablePhoneAlias("家人👨‍👩‍👧")).toBe("家人👨‍👩‍👧");
});

it("keeps a trimmed alias that fits a phone choice and never shortens a longer one", () => {
  const label = `${"工作".repeat(38)}  📱`;
  expect(readablePhoneAlias(`  ${label}  `)).toBe(label);
  expect(readablePhoneAlias(`${label}甲`)).toBeNull();
});

it("does not rely on extra spaces in an alias to tell two phones apart", () => {
  const phone = { deviceId: "a", name: "Pixel 9", alias: "Work Phone" };
  const other = { ...phone, deviceId: "b", alias: "Work  Phone" };
  expect(indistinguishablePhone(phone, [phone, other])).toBe(true);
});

it("ignores zero-width characters before comparing canonically equivalent phone names", () => {
  const phone = { deviceId: "a", name: "Café" };
  const other = { deviceId: "b", name: "Cafe\u200b\u0301" };
  expect(indistinguishablePhone(phone, [phone, other])).toBe(true);
});

it("requires proof when the full confirmation label also names another phone", () => {
  const phone = { deviceId: "a", name: "Pixel 9", alias: "Work" };
  const other = { deviceId: "b", name: "Work (Pixel 9)" };
  expect(indistinguishablePhone(phone, [phone, other])).toBe(true);
});

it("keeps visibly different aliases on matching phones editable", () => {
  const phone = { deviceId: "a", name: "Pixel 9", alias: "手机📱" };
  const other = { ...phone, deviceId: "b", alias: "手机📷" };
  expect(indistinguishablePhone(phone, [phone, other])).toBe(false);
});
