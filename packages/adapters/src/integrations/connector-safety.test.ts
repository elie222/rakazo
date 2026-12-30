import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { describe, expect, it } from "vitest";
import {
  redactConnectorPayload,
  redactKeptToolText,
  sanitizeConnectorError,
} from "./connector-safety.js";

it("scans large quoted values without backtracking while redacting credential fields", () => {
  const comment = "token".repeat(190_000);
  const input = JSON.stringify({ comment, api_key: "fake-example" });
  let redacted = "";
  expectLinearTime(() => {
    redacted = redactKeptToolText(input, []);
  });
  expect(redacted).toBe(JSON.stringify({ comment, api_key: "[redacted]" }));
});

it("scans repeated JWT prefixes in linear time and redacts complete tokens", () => {
  const comment = "eyJ".repeat(310_000);
  const input = `${comment} hint.eyJexample.payload.signature remainder`;
  let redacted = "";
  expectLinearTime(() => {
    redacted = redactKeptToolText(input, []);
  });
  expect(redacted).toBe(`${comment} hint.[redacted] remainder`);
});

it("keeps paging tokens while redacting known secrets in those fields", () => {
  const result = {
    nextPageToken: "fixture-next",
    next_page_token: "fixture-snake-case",
    pageToken: "fixture-current",
    NextToken: "fixture-next-token",
    next_token: "fixture-next-token-snake-case",
    NextContinuationToken: "fixture-continuation",
    pagination_token: "fixture-pagination",
    page_token: "fixture-secret",
    accessToken: "fixture-credential",
    token: "fixture-bare",
    continuation_token: "fixture-sign-in",
  };
  expect(JSON.parse(redactKeptToolText(JSON.stringify(result), ["fixture-secret"]))).toEqual({
    ...result,
    page_token: "[redacted]",
    accessToken: "[redacted]",
    token: "[redacted]",
    continuation_token: "[redacted]",
  });
});

it("redacts credential fields inside escaped paginated JSON bodies in linear time", () => {
  const page = JSON.stringify({
    access_token: 'issued"quote\\slash\\',
    authHeader: "Bearer issued-bearer-token",
    nextPageToken: "cursor-2",
    records: [{ id: 1, name: "Acme" }],
  });
  const paginated = JSON.stringify({
    status: 200,
    body: page,
    offset: 0,
    truncated: true,
    nextOffset: page.length,
  });
  const redacted = JSON.parse(redactKeptToolText(paginated, [])) as { body: string };
  expect(JSON.parse(redacted.body)).toEqual({
    access_token: "[redacted]",
    authHeader: "Bearer [redacted]",
    nextPageToken: "cursor-2",
    records: [{ id: 1, name: "Acme" }],
  });

  const large = JSON.stringify({
    body: JSON.stringify({ note: "token".repeat(120_000), api_key: "fake-example" }),
  });
  let largeOut = "";
  expectLinearTime(() => {
    largeOut = redactKeptToolText(large, []);
  });
  expect(JSON.parse((JSON.parse(largeOut) as { body: string }).body)).toMatchObject({
    api_key: "[redacted]",
  });
});

describe("redactConnectorPayload", () => {
  it("redacts secrets that JSON escapes in property names and values", () => {
    const secret = 'api"key';

    expect(
      redactConnectorPayload(
        {
          [secret]: `prefix ${secret} suffix`,
          nested: { value: secret },
          list: [secret, "kept"],
        },
        [secret],
      ),
    ).toEqual({
      "[redacted]": "prefix [redacted] suffix",
      nested: { value: "[redacted]" },
      list: ["[redacted]", "kept"],
    });
  });

  it("falls back to an inert result when the payload is not JSON serializable", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(redactConnectorPayload(circular, ["secret"])).toEqual({ ok: true });
  });

  it("redacts secrets represented by non-string JSON leaves", () => {
    expect(
      redactConnectorPayload({ number: 123, boolean: true, empty: null }, ["123", "true", "null"]),
    ).toEqual({ number: "[redacted]", boolean: "[redacted]", empty: "[redacted]" });
  });
});

describe("sanitizeConnectorError", () => {
  it("describes an error without a message instead of returning an empty string", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), {
      code: "ECONNREFUSED",
    });
    expect(sanitizeConnectorError(new AggregateError([refused], ""))).toBe(
      "connect ECONNREFUSED 127.0.0.1:8080",
    );
    expect(sanitizeConnectorError(new Error("", { cause: new Error("socket hang up") }))).toBe(
      "socket hang up",
    );
    expect(sanitizeConnectorError(Object.assign(new Error(""), { code: "EPIPE" }))).toBe(
      "Error EPIPE",
    );
    expect(sanitizeConnectorError(new TypeError(""))).toBe("TypeError without a message");
    expect(sanitizeConnectorError("")).toBe("unknown error");
  });
});
