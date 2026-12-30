import { describe, expect, it } from "vitest";
import { decodeLoginSecret, encodeLoginSecret } from "./bot-secrets.js";
import {
  encodeExternalLoginReference,
  isExternalLoginValue,
  parseExternalLoginReference,
} from "./external-credentials.js";

const reference = {
  v: 1 as const,
  connection: "conn1",
  item: "item0000000000000000000001",
  fields: [
    { label: "Username", hidden: false },
    { label: "Password", hidden: true },
  ],
};

describe("a saved login that refers to a credential provider", () => {
  it("decodes as a login with no fields, so no reader gets values or provider ids", () => {
    const decoded = decodeLoginSecret(encodeExternalLoginReference(reference));
    expect(decoded).toEqual({ fields: [] });
  });

  it("decodes a malformed reference the same way, never as typed fields", () => {
    expect(decodeLoginSecret(JSON.stringify({ external: { v: 2 } }))).toEqual({ fields: [] });
    expect(parseExternalLoginReference(JSON.stringify({ external: { v: 2 } }))).toBeUndefined();
  });

  it("can't be saved as a typed login", () => {
    expect(() =>
      encodeLoginSecret(decodeLoginSecret(encodeExternalLoginReference(reference))),
    ).toThrow();
  });

  it("parses only well-formed references", () => {
    expect(parseExternalLoginReference(encodeExternalLoginReference(reference))).toEqual(reference);
    // Item ids are opaque, in the provider's own form.
    const guid = { ...reference, item: "3F2504E0-4F89-11D3-9A0C-0305E82C3301" };
    expect(parseExternalLoginReference(encodeExternalLoginReference(guid))).toEqual(guid);
    for (const bad of [
      { ...reference, item: "with\nnewline" },
      { ...reference, item: "x".repeat(129) },
      { ...reference, connection: "has.dot" },
      { ...reference, fields: [] },
      {
        ...reference,
        fields: [
          { label: "Password", hidden: true },
          { label: "password", hidden: true },
        ],
      },
      { ...reference, extra: true },
    ])
      expect(parseExternalLoginReference(JSON.stringify({ external: bad }))).toBeUndefined();
    const typed = encodeLoginSecret({ fields: [{ label: "Username", value: "a", hidden: false }] });
    expect(parseExternalLoginReference(typed)).toBeUndefined();
    expect(isExternalLoginValue(JSON.parse(typed))).toBe(false);
  });
});
