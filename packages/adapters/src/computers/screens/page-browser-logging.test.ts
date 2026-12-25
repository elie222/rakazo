import { describe, expect, it } from "vitest";
import { pageBrowserFailureKind } from "./page-browser-logging.js";

describe("pageBrowserFailureKind", () => {
  it("classifies browser_run errors into privacy-safe kinds without leaking error text", () => {
    expect(
      pageBrowserFailureKind({ uncertain: true, error: "browser_run timed out after 25s" }, "run"),
    ).toBe("script_timeout");
    expect(
      pageBrowserFailureKind(
        { uncertain: false, error: "Playwright runner is unavailable: [Errno 2] No such file" },
        "run",
      ),
    ).toBe("runner_unavailable");
    expect(
      pageBrowserFailureKind(
        {
          uncertain: false,
          error:
            "This page looks like a checkout or payment page. Use browser_act for checkout actions so purchase approval can run.",
        },
        "run",
      ),
    ).toBe("purchase_blocked");
    expect(
      pageBrowserFailureKind(
        { uncertain: true, error: "AttributeError: page.context is not exposed in browser_run" },
        "run",
      ),
    ).toBe("disallowed_api");
    expect(
      pageBrowserFailureKind(
        {
          uncertain: true,
          error: "playwright._impl._errors.TimeoutError: Locator.click: Timeout 5000ms exceeded.",
        },
        "run",
      ),
    ).toBe("playwright_timeout");
    expect(
      pageBrowserFailureKind(
        { uncertain: false, error: "SyntaxError: invalid syntax (<browser_run>, line 1)" },
        "run",
      ),
    ).toBe("syntax_error");
    expect(
      pageBrowserFailureKind(
        {
          uncertain: false,
          error: "TabError: inconsistent use of tabs and spaces in indentation",
        },
        "run",
      ),
    ).toBe("syntax_error");
    expect(
      pageBrowserFailureKind(
        { uncertain: true, error: "ModuleNotFoundError: No module named 'playwright'" },
        "run",
      ),
    ).toBe("missing_module");
    expect(
      pageBrowserFailureKind(
        {
          uncertain: true,
          error: "playwright._impl._errors.Error: Target page, context or browser has been closed",
        },
        "run",
      ),
    ).toBe("playwright_error");
    expect(
      pageBrowserFailureKind({ uncertain: true, error: "KeyError: 'secret_customer_name'" }, "run"),
    ).toBe("script_error");
  });

  it("keeps non-run uncertain failures classified as uncertain", () => {
    expect(pageBrowserFailureKind({ uncertain: true, error: "KeyError: 'anything'" }, "act")).toBe(
      "uncertain",
    );
  });
});
