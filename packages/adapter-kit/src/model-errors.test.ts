import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { describe, expect, it } from "vitest";
import {
  isModelCredentialRejected,
  isRetryableProviderUnavailable,
  isSignInRetryRequest,
  isTransientModelError,
  modelQuotaRetryAt,
} from "./model-errors.js";

describe("transient model errors", () => {
  it.each([
    [
      "in-stream overload",
      "Codex error: Our servers are currently overloaded. Please try again later.",
    ],
    ["retiring server", "Model instance is draining; retry against the next instance"],
    ["overloaded status", "529 overloaded_error: Overloaded"],
    [
      "provider concurrency limit",
      "ResourceExhausted: Worker local total request limit reached (16/16)",
    ],
    [
      "rate limit",
      "429 rate_limit_error: Number of request tokens has exceeded your per-minute rate limit",
    ],
    [
      "per-minute quota",
      { status: 429, message: "Quota exceeded for quota metric 'requests' per minute" },
    ],
    ...[
      "You have hit your usage limit for requests per minute; retry after 1 second.",
      "You have hit your usage limit for tokens per minute.",
      "You have hit your usage limit per-second.",
      "Rate limit per second.",
      "Usage limit: requests-per-minute.",
      "Usage limit: tokens-per-minute.",
      "Usage limit: RPM.",
      "Usage limit: TPM.",
      "Usage limit; retry-after: 1 second.",
    ].map((message): [string, unknown] => [message, { status: 429, message }]),
    ["service unavailable", { status: 503, message: "service unavailable" }],
    ["bad gateway", new Error("502 Bad Gateway")],
    ["empty truncated stream", new Error("Stream ended without finish_reason")],
    [
      "stream ended without a finish reason",
      new Error("Example stream ended without a finish reason"),
    ],
    ["stream ended before its stop event", new Error("Anthropic stream ended before message_stop")],
    ["error injected into the stream", new Error("JSON error injected into SSE stream")],
    ["dropped fetch body", new TypeError("terminated")],
    [
      "interrupted upstream stream",
      new Error("Provider error (Example Model): stream interrupted"),
    ],
    ["provider network stop", new Error("Provider finish_reason: network_error")],
    ["fetch failure", new TypeError("fetch failed")],
    ["SDK connection failure", new Error("Connection error.")],
    ["SDK connection timeout", new Error("Request timed out.")],
    ["connection reset", new Error("read ECONNRESET")],
    ["socket hang up", new Error("socket hang up")],
    ["closed websocket", "WebSocket closed 1006"],
    ["idle stream", "Codex stream idle timeout"],
    [
      "provider timed out downloading a linked file",
      '400 data: {"error":{"code":"invalid_parameter_error","message":"Download multimodal file timed out","type":"invalid_request_error"}}',
    ],
    ["provider timed out on a file download", '400: {"message":"File download timed out"}'],
    [
      "server-side processing failure",
      "Codex error: An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID 00000000-0000-0000-0000-000000000000 in your message.",
    ],
    ["generation failure on the provider", new Error("Internal error during token generation")],
    [
      "per-minute token limit that links to billing",
      "Rate limit reached for example-model in organization org-example on tokens per min (TPM): Limit 60000, Used 51552, Requested 12568. Please try again in 4.12s. Visit https://platform.openai.com/account/rate-limits to learn more. You can increase your rate limit by adding a payment method to your account at https://platform.openai.com/account/billing.",
    ],
  ])("treats %s as transient", (_label, error) => {
    expect(isTransientModelError(error)).toBe(true);
  });

  it.each([
    ["usage limit", "You have hit your ChatGPT usage limit (plus plan). Try again in ~158 min."],
    [
      "exhausted quota",
      {
        status: 429,
        message: "You exceeded your current quota, please check your plan and billing details.",
        code: "insufficient_quota",
      },
    ],
    ["billing", { status: 402, message: "provider quota exhausted" }],
    ["payment required", '402: {"message":"This request requires more credits.","code":402}'],
    ["credit balance", "Your credit balance is too low to access the API."],
    ...[
      "You have hit your ChatGPT usage limit.",
      "insufficient_quota",
      "You exceeded your current quota.",
      "Quota exhausted.",
      "Billing limit reached.",
      "Payment required.",
      "Out of budget.",
      "You've reached your monthly usage limit; retry after 1 second.",
    ].map((message): [string, unknown] => [message, { status: 429, message }]),
    ["invalid key", { status: 401, message: "invalid_api_key: Incorrect API key provided" }],
    ["forbidden", "403 Forbidden"],
    ["context overflow", "context_length_exceeded: maximum context length is 128000 tokens"],
    ["bad request", { status: 400, message: "Unsupported parameter: temperature" }],
    ["auth failure mentioning a connection error", { status: 401, message: "Connection error." }],
    ["cancellation", new Error("Request was aborted")],
    ["unknown", new Error("Model stream ended without a terminal event")],
    [
      "a key that is not a valid header value",
      new TypeError(
        'Headers.append: "example key\nclient = Client(timeout=30, rate_limit=1)" is an invalid header value.',
      ),
    ],
  ])("treats %s as permanent", (_label, error) => {
    expect(isTransientModelError(error)).toBe(false);
  });

  it.each([
    [
      "CommandCode 400 insufficient credits",
      {
        status: 400,
        type: "invalid_request_error",
        message: "You have insufficient credits to make this request.",
      },
    ],
    ["400 out of credits", { status: 400, message: "Your account is out of credits." }],
    ["403 quota exceeded", { status: 403, message: "Quota exceeded for this account." }],
    ["402 credits exhausted", { status: 402, message: "Your credits have been exhausted." }],
  ])("does not retry the same model on exhaustion: %s", (_label, error) => {
    expect(isRetryableProviderUnavailable(error)).toBe(true);
    expect(isTransientModelError(error)).toBe(false);
  });

  it.each([
    "You've reached your 5-hour usage limit.",
    "You’ve reached your 5-hour usage limit.",
    "You've reached your weekly (7-day) usage limit.",
    "You've reached your monthly usage limit.",
    "You've reached your usage limit for this billing cycle.",
  ])("treats the exhausted usage window as permanent: %s", (message) => {
    expect(isTransientModelError({ status: 403, type: "permission_error", message })).toBe(false);
  });

  it("moves to a backup without retrying a quota that resets hours from now", () => {
    const daily = (reset: number) =>
      `429 ${JSON.stringify({
        error: {
          message: "Rate limit exceeded: free-models-per-day",
          code: 429,
          metadata: {
            headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(reset) },
          },
        },
      })}`;
    const exhausted = { errorMessage: daily(Date.now() + 10 * 60 * 60_000) };
    expect(isTransientModelError(exhausted)).toBe(false);
    expect(isRetryableProviderUnavailable(exhausted)).toBe(true);
    expect(isTransientModelError({ errorMessage: daily(Date.now() + 30_000) })).toBe(true);
  });
});

describe("provider availability classification", () => {
  it.each([
    ["dropped fetch body", new TypeError("terminated"), true],
    [
      "Codex overload",
      new Error("Codex error: Our servers are currently overloaded. Please try again later."),
      true,
    ],
    [
      "HTTP 400 before retry text",
      { status: 400, message: "429 rate limit; Retry-After 3301s" },
      false,
    ],
    [
      "HTTP 401 before retry text",
      { statusCode: 401, message: "429 rate limit; Retry-After 3301s" },
      false,
    ],
    [
      "HTTP 403 before retry text",
      { httpStatus: 403, message: "429 rate limit; Retry-After 3301s" },
      false,
    ],
    [
      "unprocessable input before retry text",
      { status: 422, message: "The request cannot be processed; 429 rate limit" },
      false,
    ],
    [
      "cancellation",
      new Error("user cancelled request; retry after 3301 seconds; 429 rate limit"),
      false,
    ],
    [
      "consent refusal",
      new Error("user declined consent; retry after 3301 seconds; 429 rate limit"),
      false,
    ],
    [
      "Kimi 403 5-hour usage limit",
      {
        status: 403,
        type: "permission_error",
        message:
          "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.",
      },
      true,
    ],
    [
      "Kimi 403 5-hour usage limit, curly apostrophe",
      {
        status: 403,
        type: "permission_error",
        message: "You\u2019ve reached your 5-hour usage limit.",
      },
      true,
    ],
    [
      "Kimi 403 weekly usage limit",
      {
        status: 403,
        type: "permission_error",
        message: "You've reached your weekly (7-day) usage limit.",
      },
      true,
    ],
    [
      "Kimi 403 monthly usage limit",
      {
        status: 403,
        type: "permission_error",
        message: "You've reached your monthly usage limit.",
      },
      true,
    ],
    [
      "Kimi 403 billing-cycle usage limit",
      {
        status: 403,
        type: "permission_error",
        message: "You've reached your usage limit for this billing cycle.",
      },
      true,
    ],
    [
      "HTTP 401 with nested Kimi 403 usage limit",
      {
        status: 401,
        cause: { status: 403, message: "You've reached your monthly usage limit." },
      },
      false,
    ],
    [
      "Kimi 403 monthly usage limit not reached",
      {
        status: 403,
        message: "You have not reached your monthly usage limit; access denied",
      },
      false,
    ],
    [
      "Kimi 401",
      {
        status: 401,
        type: "invalid_authentication_error",
        message: "The API Key appears to be invalid or may have expired.",
      },
      false,
    ],
    [
      "Kimi 403 concurrent request limit",
      {
        status: 403,
        message:
          "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again.",
      },
      false,
    ],
    [
      "generic 403 permission_error",
      { status: 403, type: "permission_error", message: "permission denied" },
      false,
    ],
    [
      "ChatGPT usage limit",
      new Error("You have hit your ChatGPT usage limit (plus plan). Try again in ~158 min."),
      true,
    ],
    ["ChatGPT usage limit without a plan", "You have hit your ChatGPT usage limit.", true],
    [
      "HTTP 401 with ChatGPT usage limit text",
      { status: 401, message: "You have hit your ChatGPT usage limit." },
      false,
    ],
    ["quota exhaustion", { status: 402, message: "provider quota exhausted" }, true],
    ["insufficient balance", { status: 402, message: "Insufficient Balance" }, true],
    [
      "explicit balance error with generic request code",
      '402: {"message":"Insufficient Balance","type":"insufficient_balance_error","code":"invalid_request_error"}',
      true,
    ],
    [
      "authentication failure with a nested balance error",
      { status: 401, cause: { status: 402, type: "insufficient_balance_error" } },
      false,
    ],
    [
      "balance error with invalid parameters",
      { status: 402, type: "insufficient_balance_error", message: "Unsupported parameter" },
      false,
    ],
    [
      "payment status with an ordinary invalid request",
      { status: 402, code: "invalid_request_error", message: "Invalid tool schema" },
      false,
    ],
    [
      "CommandCode 400 insufficient credits",
      {
        status: 400,
        type: "invalid_request_error",
        message:
          "You have insufficient credits to make this request. Please purchase more credits to continue using the service.",
      },
      true,
    ],
    [
      "400 insufficient credits as text",
      "400 invalid_request_error: You have insufficient credits to make this request.",
      true,
    ],
    ["400 out of credits", { status: 400, message: "Your account is out of credits." }, true],
    [
      "400 exceeded quota",
      { status: 400, message: "You exceeded your current quota, please check your plan." },
      true,
    ],
    [
      "400 usage limit reached",
      { status: 400, message: "You've reached your weekly usage limit." },
      true,
    ],
    ["402 credits exhausted", { status: 402, message: "Your credits have been exhausted." }, true],
    [
      "400 credit balance too low",
      { status: 400, message: "Your credit balance is too low." },
      true,
    ],
    [
      "403 insufficient balance",
      { status: 403, message: "Insufficient balance. Please top up." },
      true,
    ],
    [
      "403 quota exceeded",
      { status: 403, type: "permission_error", message: "Quota exceeded for this account." },
      true,
    ],
    [
      "400 mentioning credits in a validation message",
      { status: 400, message: "Invalid parameter: credits must be a positive integer." },
      false,
    ],
    [
      "400 balance lookup failure",
      { status: 400, message: "Unable to retrieve credit balance." },
      false,
    ],
    [
      "400 validation error mentioning insufficient credits",
      { status: 400, message: "Validation failed: insufficient credits field is malformed." },
      false,
    ],
    [
      "400 unsupported parameter beside a credit balance",
      { status: 400, message: "Unsupported parameter: temperature; credit balance unchanged" },
      false,
    ],
    [
      "400 context length beside a quota phrase",
      { status: 400, message: "context_length_exceeded: quota exceeded for tokens" },
      false,
    ],
    [
      "400 model not found",
      { status: 400, message: "Model not found; you have insufficient credits to list models" },
      false,
    ],
    [
      "400 invalid request without exhaustion",
      { status: 400, type: "invalid_request_error", message: "Messages must not be empty." },
      false,
    ],
    [
      "401 wrapping insufficient credits",
      { status: 401, message: "You have insufficient credits to make this request." },
      false,
    ],
    [
      "401 wrapping a nested 400 exhaustion",
      { status: 401, cause: { status: 400, message: "Insufficient credits." } },
      false,
    ],
    [
      "403 permission denied beside an exhaustion phrase",
      { status: 403, message: "Permission denied; insufficient credits to share this project" },
      false,
    ],
    [
      "403 forbidden without exhaustion",
      { status: 403, message: "Forbidden: account suspended" },
      false,
    ],
    [
      "400 invalid api key beside an exhaustion phrase",
      { status: 400, message: "Invalid API key; out of credits" },
      false,
    ],
    [
      "400 cancellation beside an exhaustion phrase",
      { status: 400, message: "Request was aborted; insufficient credits" },
      false,
    ],
    [
      "400 per-minute window",
      { status: 400, message: "You have hit your usage limit for tokens per minute." },
      false,
    ],
    [
      "exhaustion phrase without a 4xx status",
      new Error("Something about insufficient credits"),
      false,
    ],
    ["plain status", new Error("503 provider unavailable"), true],
    ["HTTP server status", new Error("HTTP 500"), true],
    ["context overflow", new Error("context_length_exceeded; retry after 60s"), false],
    ["transient server failure", { status: 503, message: "service unavailable" }, true],
  ])("classifies %s", (_label, error, expected) => {
    expect(isRetryableProviderUnavailable(error)).toBe(expected);
  });
});

describe("OpenAI prepaid credit exhaustion", () => {
  const noCredits = [
    "You have no credits remaining. Add credits to continue using the API at",
    "https://example.test/credits.",
  ].join(" ");

  it.each([
    ["statusless no-credits message", new Error(noCredits)],
    [
      "statusless credit_balance_exhausted text",
      new Error(`credit_balance_exhausted: ${noCredits}`),
    ],
    ["code only", { code: "credit_balance_exhausted" }],
    ["HTTP 429 credit_balance_exhausted", { status: 429, code: "credit_balance_exhausted" }],
  ])("moves to a backup without retrying the same model: %s", (_label, error) => {
    expect(isRetryableProviderUnavailable(error)).toBe(true);
    expect(isTransientModelError(error)).toBe(false);
  });

  it.each([`401 invalid_api_key: ${noCredits}`, `${noCredits} invalid api key`])(
    "does not treat a credit message with an auth marker as fallback-eligible: %s",
    (error) => {
      expect(isRetryableProviderUnavailable(new Error(error))).toBe(false);
    },
  );
});

describe("rejected model credentials", () => {
  it.each([
    '401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}',
    'Token refresh failed. status=400; body={"error":"invalid_grant","error_description":"Refresh token not found or invalid"}',
    "401 Incorrect API key provided",
    "invalid_api_key",
    "Your authentication token has been invalidated.",
    '400 {"type":"error","error":{"type":"invalid_request_error","message":"This API key is not scoped to a workspace."}}',
  ])("rejects %s without a retry", (message) => {
    expect(isModelCredentialRejected(new Error(message))).toBe(true);
    expect(isTransientModelError(new Error(message))).toBe(false);
  });

  it.each([
    "503 overloaded",
    "429 rate limit",
    "context_length_exceeded",
    "400 bad request",
    "403 permission_error: model not allowed",
  ])("does not reject %s", (message) => {
    expect(isModelCredentialRejected(new Error(message))).toBe(false);
  });
});

describe("message-only API status wrappers", () => {
  it("uses a backup for exhausted credits reported inside a parenthesized API status", () => {
    const error = new Error(
      'API error (403): {"error":"You have run out of credits or need a Grok subscription"}',
    );
    expect(isRetryableProviderUnavailable(error)).toBe(true);
    expect(isTransientModelError(error)).toBe(false);
  });

  it.each([
    "API error (403): Permission denied: out of credits",
    "API error (401): You have run out of credits",
    "API error (400): Unsupported parameter: credits",
  ])("does not classify a terminal response as an outage: %s", (error) => {
    expect(isRetryableProviderUnavailable(error)).toBe(false);
    expect(isTransientModelError(error)).toBe(false);
  });
});

describe("postfixed credential failures", () => {
  it.each(["credential expired", "credential revoked", "token expired", "token revoked"])(
    "recognizes %s even beside a retryable transport hint",
    (message) => {
      const error = new Error(`${message}; request timeout`);
      expect(isModelCredentialRejected(error)).toBe(true);
      expect(isRetryableProviderUnavailable(error)).toBe(false);
      expect(isTransientModelError(error)).toBe(false);
    },
  );
  it.each(["token missing", "credential missing"])("does not retry %s", (message) => {
    expect(isRetryableProviderUnavailable(`${message}; timeout`)).toBe(false);
  });
  it("does not treat an expired credential plus exhausted quota as account exhaustion", () => {
    expect(
      isRetryableProviderUnavailable({
        status: 403,
        message: "credential expired; quota exhausted",
      }),
    ).toBe(false);
  });
});

describe("sign-in retry requests", () => {
  it("recognises a sign-in service asking for a retry", () => {
    const error = new Error(
      '400 Bad Request: {"error":"request_failed","error_description":"The request failed to be processed, please try again"}',
    );
    expect(isSignInRetryRequest(error)).toBe(true);
    expect(isTransientModelError(error)).toBe(false);
  });

  it("recognises a sign-in error that carries the OAuth code itself", () => {
    const error = Object.assign(new Error("Device sign-in failed (status 400)."), {
      code: "request_failed",
    });
    expect(isSignInRetryRequest(error)).toBe(true);
  });
});

describe("HTTP/2 session teardown errors", () => {
  it.each([
    [
      "ERR_HTTP2_INVALID_SESSION",
      Object.assign(new Error("The session has been destroyed"), {
        code: "ERR_HTTP2_INVALID_SESSION",
      }),
    ],
    [
      "ERR_HTTP2_STREAM_CANCEL",
      Object.assign(new Error("The pending stream has been canceled"), {
        code: "ERR_HTTP2_STREAM_CANCEL",
      }),
    ],
    [
      "ERR_HTTP2_GOAWAY_SESSION",
      Object.assign(new Error("Session closed with GOAWAY"), { code: "ERR_HTTP2_GOAWAY_SESSION" }),
    ],
    ["session has been destroyed message", new Error("The session has been destroyed")],
    ["pending stream has been canceled message", new Error("The pending stream has been canceled")],
  ])("classifies %s as a retryable transient error", (_label, error) => {
    expect(isRetryableProviderUnavailable(error)).toBe(true);
    expect(isTransientModelError(error)).toBe(true);
  });
});

describe("status codes in long messages", () => {
  it("reads a status after spacing and a separator", () => {
    expect(isModelCredentialRejected("status code =  401 invalid api key")).toBe(true);
  });

  it("stays fast on long runs of spacing after a status word", () => {
    expectLinearTime(() => {
      isTransientModelError(`status${"\t".repeat(200_000)}x`);
      isModelCredentialRejected(`http status${"\t".repeat(200_000)}x`);
    });
  });
});

describe("replenishable model quotas", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  const hour = 3_600_000;
  const minute = 60_000;

  it.each([
    [
      "ChatGPT reported reset",
      "You have hit your ChatGPT usage limit (plus plan). Try again in ~158 min.",
      159 * minute,
    ],
    ["ChatGPT unknown reset", "You have hit your ChatGPT usage limit.", hour],
    [
      "Kimi five-hour quota",
      { status: 403, message: "You've reached your 5-hour usage limit." },
      hour,
    ],
    [
      "Kimi weekly quota",
      { status: 403, message: "You've reached your weekly (7-day) usage limit." },
      hour,
    ],
    ["Monthly quota", { status: 429, message: "You've reached your monthly usage limit." }, hour],
    [
      "Billing-cycle quota",
      { status: 403, message: "You've reached your usage limit for this billing cycle." },
      hour,
    ],
    [
      "Daily quota with reset header",
      `429 Rate limit exceeded: free-models-per-day; x-ratelimit-reset: ${now + 10 * hour}`,
      10 * hour + minute,
    ],
    [
      "Weekly quota with ISO reset",
      "403 You've reached your weekly usage limit. Resets at 2026-12-23T12:00:00Z.",
      7 * 24 * hour + minute,
    ],
  ])("schedules %s", (_label, error, delay) => {
    expect(modelQuotaRetryAt(error, now)).toBe(now + delay);
  });

  it.each([
    "429 rate limit",
    "429 tokens per minute",
    "429 usage limit for requests per minute",
    "429 insufficient_quota",
    "429 credit_balance_exhausted",
    "402 Payment required",
    "403 insufficient balance",
    "403 Your account is out of credits",
    "401 You have hit your ChatGPT usage limit.",
    "403 You have not reached your monthly usage limit",
    "400 context_length_exceeded",
    "400 unsupported parameter",
    "503 overloaded",
    "Request was aborted",
    "Invalid API key",
    "The model hit its output limit",
  ])("does not schedule %s", (error) => {
    expect(modelQuotaRetryAt(error, now)).toBeUndefined();
  });

  it("stays fast on long runs of spacing in malformed quota reset messages", () => {
    const padding = "\t".repeat(200_000);
    const prefix = "You have hit your ChatGPT usage limit.";

    expectLinearTime(() => {
      modelQuotaRetryAt(`${prefix} Resets at${padding}unknown`, now);
      modelQuotaRetryAt(`${prefix} Try again in${padding}unknown`, now);
      modelQuotaRetryAt(`${prefix} Try again in${padding}:${padding}~${padding}unknown`, now);
    });
  });

  describe("whitespace-heavy quota reset messages", () => {
    const padding = "\t".repeat(50_000);
    const prefix = "You have hit your ChatGPT usage limit.";

    it.each([
      ["ISO reset without separator", `Resets at${padding}2026-12-16T17:00:00Z`, 5 * hour + minute],
      [
        "ISO reset with separator",
        `Resets at${padding}:${padding}2026-12-16T17:00:00Z`,
        5 * hour + minute,
      ],
      [
        "ISO reset with timezone",
        `Resets at${padding}2026-12-16T18:00:00+01:00`,
        5 * hour + minute,
      ],
      ["relative reset without separator", `Try again in${padding}158 min.`, 159 * minute],
      ["relative reset with separator", `Try again in${padding}:${padding}158 min.`, 159 * minute],
      ["relative approximate reset", `Try again in${padding}~${padding}158 min.`, 159 * minute],
      [
        "relative reset with both markers",
        `Try again in${padding}:${padding}~${padding}158 min.`,
        159 * minute,
      ],
      ["malformed ISO reset", `Resets at${padding}unknown`, hour],
      ["malformed relative reset", `Try again in${padding}unknown`, hour],
      ["malformed approximate reset", `Try again in${padding}:${padding}~${padding}unknown`, hour],
    ])("handles %s", (_label, message, delay) => {
      expect(modelQuotaRetryAt(`${prefix} ${message}`, now)).toBe(now + delay);
    });
  });

  it("does not defer an ordinary short rate window", () => {
    expect(
      modelQuotaRetryAt(`429 rate limit; x-ratelimit-reset: ${now + 30_000}`, now),
    ).toBeUndefined();
  });
});

describe("structured quota reset times", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  const reset = Date.parse("2026-12-16T17:00:00Z");
  const buffer = 60_000;

  it.each([
    { resets_at: reset / 1000 },
    { resets_at: reset },
    { reset_at: reset / 1000 },
    { resets_at: "2026-12-16T17:00:00Z" },
    { resets_at: "2026-12-16T18:00:00+01:00" },
    { resets_in_seconds: 18_000 },
    { reset_after_seconds: 18_000 },
  ])("honors a structured reset: %j", (fields) => {
    expect(
      modelQuotaRetryAt(
        {
          status: 429,
          error: {
            type: "usage_limit_reached",
            message: "You have hit your ChatGPT usage limit",
            ...fields,
          },
        },
        now,
      ),
    ).toBe(reset + buffer);
  });

  it("honors a textual timestamp with a timezone offset", () => {
    expect(
      modelQuotaRetryAt(
        "You have hit your ChatGPT usage limit. Resets at 2026-12-16T18:00:00+01:00",
        now,
      ),
    ).toBe(reset + buffer);
  });

  it("honors reset metadata inside a serialized provider error", () => {
    expect(
      modelQuotaRetryAt(
        JSON.stringify({
          error: {
            type: "usage_limit_reached",
            message: "You have hit your ChatGPT usage limit",
            resets_at: reset / 1000,
          },
        }),
        now,
      ),
    ).toBe(reset + buffer);
  });

  it("falls back to hourly retries for an expired reset timestamp", () => {
    expect(
      modelQuotaRetryAt(
        {
          status: 429,
          error: {
            type: "usage_limit_reached",
            resets_at: (now - 60_000) / 1000,
          },
        },
        now,
      ),
    ).toBe(now + 3_600_000);
  });

  it("does not treat structured reset metadata as proof of subscription exhaustion", () => {
    expect(
      modelQuotaRetryAt(
        {
          status: 429,
          error: {
            type: "rate_limit_exceeded",
            message: "Requests per minute exceeded",
            resets_in_seconds: 60,
          },
        },
        now,
      ),
    ).toBeUndefined();
  });

  it("does not schedule retries for exhausted prepaid credits with reset metadata", () => {
    expect(
      modelQuotaRetryAt(
        {
          status: 429,
          error: {
            type: "insufficient_quota",
            resets_at: reset / 1000,
          },
        },
        now,
      ),
    ).toBeUndefined();
  });
});
