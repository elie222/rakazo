import { TOOL_QUESTION_MESSAGE_MAX } from "@rakazo/contracts";
import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { describe, expect, it } from "vitest";
import {
  redactConnectorPayload,
  redactedAsk,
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
    page_token: "fixture-secret",
    accessToken: "fixture-credential",
  };
  expect(JSON.parse(redactKeptToolText(JSON.stringify(result), ["fixture-secret"]))).toEqual({
    ...result,
    page_token: "[redacted]",
    accessToken: "[redacted]",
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

it("redacts a server's credential from the question it asks, but not the answers it reads back", async () => {
  const secret = "fake-credential-0123456789";
  let shown: Parameters<NonNullable<ReturnType<typeof redactedAsk>>>[0] | undefined;
  const ask = redactedAsk(
    async (question) => {
      shown = question;
      return { action: "decline" };
    },
    () => [secret],
  );
  await ask?.(
    {
      source: "Example app",
      message: `Use key ${secret}?`,
      fields: [
        {
          name: "pick",
          label: `Key ${secret}`,
          description: secret,
          required: true,
          type: "choice",
          options: [{ value: secret, label: secret }],
        },
      ],
    },
    new AbortController().signal,
  );
  const field = shown?.fields[0];
  const option = field?.type === "choice" ? field.options[0] : undefined;
  const visible = [shown?.message, field?.label, field?.description, option?.label].join(" ");
  expect(visible).not.toContain(secret);
  expect(option?.value).toBe(secret);
});

it("keeps a redacted question within its limits and leaves a text default as the server sent it", async () => {
  let shown: Parameters<NonNullable<ReturnType<typeof redactedAsk>>>[0] | undefined;
  const ask = redactedAsk(
    async (question) => {
      shown = question;
      return { action: "decline" };
    },
    () => ["k"],
  );
  await ask?.(
    {
      source: "Example app",
      message: "k".repeat(TOOL_QUESTION_MESSAGE_MAX),
      fields: [
        { name: "note", label: "Note", required: false, type: "text", maxLength: 50, default: "k" },
      ],
    },
    new AbortController().signal,
  );
  expect(shown?.message).toHaveLength(TOOL_QUESTION_MESSAGE_MAX);
  expect(shown?.fields[0]).toMatchObject({ default: "k" });
});
