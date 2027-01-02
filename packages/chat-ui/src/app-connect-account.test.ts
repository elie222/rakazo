import { expect, it } from "vitest";
import { accountOptions } from "./app-connect-account";

it("keeps selectable personal accounts and omits redundant app names", () => {
  const row = { id: "parent", enabled: true, oauthStatus: "connected" as const, name: " mail " };
  expect(
    accountOptions("Mail", [
      row,
      { ...row, id: "child", name: " Work " },
      { ...row, enabled: false },
      { ...row, organization: true },
      { ...row, manageable: false },
      { ...row, oauthStatus: "reconnect" },
    ]),
  ).toStrictEqual([
    { id: "parent", label: undefined },
    { id: "child", label: "Work" },
  ]);
});
