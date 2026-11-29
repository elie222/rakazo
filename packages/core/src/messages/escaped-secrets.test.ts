import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { expect, it } from "vitest";
import { redactSecretsInJsonEscapes } from "./escaped-secrets.js";

/** A short first line with spaces, then a long one with a quote and characters outside ASCII. */
const key = '-----BEGIN FAKE KEY-----\n"AAAlongsecretbody0123456789éł\ud83d\ude42';
/** Python's `json.dumps` writes each character outside ASCII as `\uXXXX`. */
const python =
  '{"note": "-----BEGIN FAKE KEY-----\\n\\"AAAlongsecretbody0123456789\\u00e9\\u0142\\ud83d\\ude42"}';

it("hides a value whole inside JSON text, however its serializer escaped it", () => {
  expect(redactSecretsInJsonEscapes(python, [key])).toBe('{"note": "[redacted]"}');
  expect(redactSecretsInJsonEscapes(JSON.stringify({ note: key }), [key])).toBe(
    JSON.stringify({ note: "[redacted]" }),
  );
});

it("reads each escape a serializer may write for one character", () => {
  const value = "fake/créd'\\key-0123456789";
  // `\/`, a hex digit in capitals, an ASCII character as `\uXXXX`, and the value's own backslash.
  const field = '{"a":"fake\\/cr\\u00E9d\\u0027\\\\key-0123456789"}';
  expect(redactSecretsInJsonEscapes(field, [value])).toBe('{"a":"[redacted]"}');
});

it("reads a value behind three layers of JSON escapes", () => {
  // A field carries JSON as text, a payload quotes that field, and a note quotes the payload.
  const quoted = JSON.stringify(JSON.stringify(python));
  expect(redactSecretsInJsonEscapes(quoted, [key])).toBe(
    JSON.stringify(JSON.stringify('{"note": "[redacted]"}')),
  );
});

it("finds a value at the end of a cut text, where its JSON string never closes", () => {
  const cut =
    '{"note": "Signed in with -----BEGIN FAKE KEY-----\\n\\"AAAlongsecretbody0123456789\\u00e9\\u0142\\ud83d\\ude42';
  expect(redactSecretsInJsonEscapes(cut, [key])).toBe('{"note": "Signed in with [redacted]');
});

it("leaves the text around a value as it was written", () => {
  const field =
    '{"note": "caf\\u00e9 -----BEGIN FAKE KEY-----\\n\\"AAAlongsecretbody0123456789\\u00e9\\u0142\\ud83d\\ude42, ok\\/done"}';
  expect(redactSecretsInJsonEscapes(field, [key])).toBe(
    '{"note": "caf\\u00e9 [redacted], ok\\/done"}',
  );
});

it("keeps a JSON string's closing quote when a value ends on the backslash of an escape", () => {
  // Each value's last backslash is the first half of a `\\` the JSON string closes after. The
  // marker takes the escape whole and leaves the quote, so the JSON still reads as JSON.
  expect(redactSecretsInJsonEscapes(JSON.stringify({ msg: "abc\\" }), ["abc\\"])).toBe(
    '{"msg":"[redacted]"}',
  );
  expect(redactSecretsInJsonEscapes(JSON.stringify({ msg: "end\\\\" }), ["end\\\\"])).toBe(
    '{"msg":"[redacted]"}',
  );
  expect(redactSecretsInJsonEscapes(JSON.stringify({ m: 'a"b\\' }), ['a"b\\'])).toBe(
    '{"m":"[redacted]"}',
  );
});

it("keeps both layers parseable when a value ending on a backslash sits twice-encoded", () => {
  const field = JSON.stringify(JSON.stringify({ msg: "abc\\" }));
  const out = redactSecretsInJsonEscapes(field, ["abc\\"]);
  const quoted = JSON.parse(out);
  expect(typeof quoted).toBe("string");
  expect(JSON.parse(quoted as string)).toEqual({ msg: "[redacted]" });
  expect(out).not.toContain("abc");
});

it("stays linear on a long text of escapes", () => {
  const escapes = '\\"a\\'.repeat(150_000);
  expectLinearTime(() => {
    for (const text of [escapes, `${escapes}${python}`, python.repeat(5_000)]) {
      expect(redactSecretsInJsonEscapes(text, [key])).not.toContain("BEGIN");
    }
  });
});
