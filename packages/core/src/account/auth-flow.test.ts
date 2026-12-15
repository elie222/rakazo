import { describe, expect, it } from "vitest";
import type { AuthFlowEvent, AuthFlowState } from "./auth-flow.js";
import { authCapabilities, authFlow, initialAuthFlow } from "./auth-flow.js";

type Capabilities = { passwordAuth: boolean };

function run(events: AuthFlowEvent<Capabilities>[], state = initialAuthFlow<Capabilities>("in")) {
  return events.reduce<AuthFlowState<Capabilities>>(authFlow, state);
}

describe("authFlow", () => {
  it("tracks loading, loaded and failed capabilities", () => {
    expect(authCapabilities(run([]))).toBeNull();
    expect(
      authCapabilities(run([{ type: "loaded", capabilities: { passwordAuth: true } }])),
    ).toEqual({ passwordAuth: true });
    const failed = run([{ type: "loadFailed" }, { type: "retry" }]);
    expect(failed.capabilities).toEqual({ status: "failed" });
    expect(failed.attempt).toBe(1);
    expect(run([{ type: "loadFailed" }, { type: "load" }]).capabilities).toEqual({
      status: "loading",
    });
  });

  it("returns from the code step to the email form, then the chooser", () => {
    const code = run([{ type: "chooseEmail" }, { type: "codeSent" }]);
    expect(code.step).toBe("code");
    expect(run([{ type: "back" }], code).step).toBe("email");
    expect(run([{ type: "back" }, { type: "back" }], code).step).toBe("start");
  });

  it("returns from a code that arrived after the caller went back to the chooser", () => {
    const late = run([{ type: "chooseEmail" }, { type: "back" }, { type: "codeSent" }]);
    expect(late.step).toBe("code");
    expect(run([{ type: "back" }], late).step).toBe("start");
  });

  it("drops a code or email step when capabilities reload, but keeps a sent email", () => {
    expect(run([{ type: "chooseEmail" }, { type: "codeSent" }, { type: "load" }]).step).toBe(
      "start",
    );
    expect(run([{ type: "emailSent" }, { type: "load" }]).step).toBe("sent");
  });

  it("switches modes only while the form is showing", () => {
    expect(run([{ type: "chooseEmail" }, { type: "switchMode", mode: "up" }])).toMatchObject({
      mode: "up",
      step: "email",
    });
    expect(run([{ type: "codeSent" }, { type: "switchMode", mode: "up" }]).mode).toBe("in");
  });

  it("goes back to the form the reset email was sent from, or the start on a new server", () => {
    const sent = run([
      { type: "chooseEmail" },
      { type: "switchMode", mode: "forgot" },
      { type: "emailSent" },
    ]);
    expect(run([{ type: "backToSignIn" }], sent)).toMatchObject({ mode: "in", step: "email" });
    expect(run([{ type: "load" }, { type: "backToSignIn" }], sent)).toMatchObject({
      mode: "in",
      step: "start",
    });
  });

  it("ignores a sign-in code that lands after the caller opened a password reset", () => {
    const reset = run([
      { type: "chooseEmail" },
      { type: "switchMode", mode: "forgot" },
      { type: "codeSent" },
    ]);
    expect(reset.step).toBe("email");
    expect(run([{ type: "switchMode", mode: "in" }], reset).mode).toBe("in");
  });
});
