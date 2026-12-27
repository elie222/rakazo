import { expect, it } from "vitest";
import { accountChoice } from "./app-connect";

it("only switches from reuse to creation for an explicit draft, even when left blank", () => {
  expect(accountChoice("Mail", " Work ", null)).toEqual({ kind: "reuse", label: "Work" });
  expect(accountChoice("Mail", "Work", "")).toEqual({ kind: "add" });
  expect(accountChoice("Mail", undefined, null)).toEqual({ kind: "signIn" });
});

it.each(["", "  ", " mail "])("keeps an unlabeled account usable without repeating %j", (name) => {
  expect(accountChoice("Mail", name, null)).toStrictEqual({ kind: "reuse", label: undefined });
});
