// @vitest-environment jsdom
import { deferred } from "@rakazo/core/test-async";
import { tokensForAppearance } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SignIn from "../../app/sign-in";
import { rpc } from "../api/api";
import type * as Endpoint from "../api/endpoint";
import { settledSessionToken } from "../api/session";
import type { NativeActionButtonProps } from "../native/native-controls";
import { confirmUnsentSendLoss } from "../thread/send/unsent-send-warning";
import {
  passwordResetCapabilities,
  sendSignInCode,
  signIn,
  signInWithCode,
  signUp,
} from "./api-auth";
import { passkeySignInAvailable, signInWithPasskey } from "./passkey";
import { continueWithSso } from "./sso";

const route = vi.hoisted(() => ({ mode: "in", waiting: false, redirect: vi.fn() }));
const router = vi.hoisted(() => ({ replace: vi.fn() }));
const server = vi.hoisted(() => ({ base: "https://example.invalid", refocus: () => {} }));

vi.mock("expo-router", () => ({
  Redirect: ({ href }: { href: string }) => {
    route.redirect(href);
    return null;
  },
  useRouter: () => router,
  useLocalSearchParams: () => route,
  useFocusEffect: (effect: () => void) => {
    server.refocus = effect;
  },
}));
vi.mock("react-native", () => {
  const Container = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    Platform: { OS: "ios" },
    Keyboard: { dismiss: vi.fn() },
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    KeyboardAvoidingView: Container,
    TouchableWithoutFeedback: Container,
    ActivityIndicator: ({ accessibilityLabel }: { accessibilityLabel?: string }) => (
      <div role="progressbar" aria-label={accessibilityLabel} />
    ),
    View: Container,
    ScrollView: Container,
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    TextInput: ({
      accessibilityLabel,
      placeholder,
      secureTextEntry,
      textContentType,
      autoComplete,
      keyboardType,
      maxLength,
      value,
      onChangeText,
      onSubmitEditing,
    }: {
      accessibilityLabel?: string;
      placeholder: string;
      secureTextEntry?: boolean;
      textContentType?: string;
      autoComplete?: string;
      keyboardType?: string;
      maxLength?: number;
      value?: string;
      onChangeText?: (value: string) => void;
      onSubmitEditing?: () => void;
    }) => (
      <input
        aria-label={accessibilityLabel ?? placeholder}
        type={secureTextEntry ? "password" : "text"}
        data-text-content-type={textContentType}
        autoComplete={autoComplete}
        inputMode={keyboardType === "number-pad" ? "numeric" : undefined}
        maxLength={maxLength}
        value={value}
        onChange={(event) => onChangeText?.(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") onSubmitEditing?.();
        }}
      />
    ),
    Pressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
      <button type="button" onClick={onPress}>
        {children}
      </button>
    ),
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 1, fontScale: 1 }),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    accessibilityLabel,
    prominence = "primary",
    onPress,
    disabled,
  }: NativeActionButtonProps) => (
    <button
      type="button"
      aria-label={accessibilityLabel}
      data-prominence={prominence}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));
vi.mock("../native/native", () => ({
  useMobileTokens: () => tokensForAppearance("light"),
  useResolvedAppearance: () => "light",
}));
vi.mock("expo-apple-authentication", () => ({
  isAvailableAsync: vi.fn(async () => true),
  AppleAuthenticationButton: ({
    onPress,
    accessibilityLabel,
  }: {
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" data-native-provider="true" onClick={onPress}>
      {accessibilityLabel ?? "Continue with Apple"}
    </button>
  ),
  AppleAuthenticationButtonType: { CONTINUE: 1, SIGN_IN: 0, SIGN_UP: 2 },
  AppleAuthenticationButtonStyle: { WHITE: 0, WHITE_OUTLINE: 1, BLACK: 2 },
}));
vi.mock("react-native-svg", () => ({
  default: () => null,
  Path: () => null,
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => server.base,
  selectedSpaceId: () => null,
  captureApiRequestContext: async () => ({
    apiBase: server.base,
    sessionGeneration: 1,
    headers: {},
  }),
  rpc: vi.fn(),
}));
vi.mock("../api/endpoint", async (importOriginal) => ({
  ...(await importOriginal<typeof Endpoint>()),
  displayApiHost: () => "example.invalid",
  usesCustomApiBase: (base: string) => base !== "https://example.invalid",
}));
vi.mock("../api/session", () => ({
  currentSessionGeneration: () => 1,
  settledSessionToken: vi.fn().mockResolvedValue(null),
}));
vi.mock("./api-auth", () => ({
  passwordResetCapabilities: vi.fn(),
  requestPasswordReset: vi.fn(),
  sendSignInCode: vi.fn(),
  signIn: vi.fn(),
  signInWithCode: vi.fn(),
  signUp: vi.fn(),
}));
vi.mock("../api/api-server", () => ({ switchAccount: vi.fn() }));
vi.mock("../api/server-headers", () => ({ serverHeaders: () => ({}) }));
const noParkedAccounts: never[] = [];
vi.mock("../api/server-sessions", () => ({
  parkedAccounts: () => noParkedAccounts,
  subscribeParkedAccounts: () => () => undefined,
}));
vi.mock("../composer/incoming-share", () => ({ hasIncomingShare: () => route.waiting }));
vi.mock("./sso", () => ({ continueWithSso: vi.fn() }));
vi.mock("./passkey", () => ({ passkeySignInAvailable: vi.fn(), signInWithPasskey: vi.fn() }));
vi.mock("../thread/send/unsent-send-warning", () => ({ confirmUnsentSendLoss: vi.fn() }));
vi.mock("../api/user-error", () => ({ credentialIssueText: vi.fn(), errorText: vi.fn() }));

const capabilities = {
  passwordAuth: true,
  passwordReset: true,
  resetUrl: "https://example.invalid/reset-password",
  sso: null,
};
const exampleSso = { name: "Example", availability: "available" as const };
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  route.mode = "in";
  route.waiting = false;
  server.base = "https://example.invalid";
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(passwordResetCapabilities).mockResolvedValue(capabilities);
  vi.mocked(passkeySignInAvailable).mockReset().mockResolvedValue(false);
  vi.mocked(signInWithPasskey).mockReset();
  // No waiting messages: every ordinary sign-in goes through without a prompt.
  vi.mocked(confirmUnsentSendLoss).mockResolvedValue(true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
async function render() {
  await act(async () => root.render(<SignIn />));
}
function labelOf(node: Element) {
  return node.textContent?.replace(/\s+/g, " ").trim() ?? "";
}
function ssoButtons() {
  return [...host.querySelectorAll("button")].filter(
    (button) => labelOf(button) === "Continue with Example",
  );
}
function button(label: string) {
  return [...host.querySelectorAll("button")].find((button) => labelOf(button) === label);
}
function input(label: string) {
  return host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
}
async function type(field: HTMLInputElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function press(label: string) {
  await act(async () => button(label)!.click());
}
function expectBefore(first: Element, second: Element) {
  expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

it.each(["in", "up"])("offers a provider before the email form in %s mode", async (mode) => {
  route.mode = mode;
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, sso: exampleSso });
  await render();
  expect(input("Email")).toBeNull();
  expect(button("Continue with Example")).toBeDefined();
  expect(button("Continue with email")).toBeDefined();
  expect(host.textContent).toContain("Welcome to Rakazo");
  expect(host.textContent).not.toContain("account?");
  await press("Continue with email");
  expect(input("Email")).not.toBeNull();
  expect(input("Name") === null).toBe(mode === "in");
  // Switching between signing in and creating an account stays on the email form.
  await press(mode === "in" ? "Sign up" : "Sign in");
  expect(input("Email")).not.toBeNull();
  expect(input("Name") === null).toBe(mode === "up");
  expect(button("Back")).toBeDefined();
  await press("Back");
  expect(input("Email")).toBeNull();
});

it.each(["in", "up"])(
  "shows one primary SSO action without credentials in SSO-only %s mode",
  async (mode) => {
    route.mode = mode;
    vi.mocked(passwordResetCapabilities).mockResolvedValue({
      ...capabilities,
      passwordAuth: false,
      sso: exampleSso,
    });
    await render();
    expect(ssoButtons()).toHaveLength(1);
    expect(ssoButtons()[0]!.disabled).toBe(false);
    expect(host.querySelector('button[data-prominence="quiet"]')).toBeNull();
    expect(host.querySelector("input")).toBeNull();
  },
);

it("offers native provider controls and uses browser OAuth for sign-in", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({
    ...capabilities,
    sso: null,
    providers: [
      { id: "oidc", name: "Company" },
      { id: "google", name: "Google" },
      { id: "apple", name: "Apple" },
    ],
  });
  vi.mocked(continueWithSso).mockResolvedValue(false);
  await render();
  expect(input("Email")).toBeNull();
  expect(button("Continue with Google")).toBeDefined();
  expect(button("Continue with Apple")).toBeDefined();
  expect(host.querySelector("[data-native-provider]")).not.toBeNull();
  expect(button("Continue with email")).toBeDefined();
  expect(
    button("Continue with email")!.compareDocumentPosition(button("Continue with Company")!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await press("Continue with Company");
  expect(continueWithSso).toHaveBeenCalledWith("sign-in", "oidc");
  await press("Continue with Google");
  expect(continueWithSso).toHaveBeenCalledWith("sign-in", "google");
  await press("Continue with Apple");
  expect(continueWithSso).toHaveBeenCalledWith("sign-in", "apple");
  await press("Continue with email");
  expect(input("Email")).not.toBeNull();
});

it("hides social buttons when the server configures none", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, sso: null });
  await render();
  expect(host.textContent).not.toContain("Continue with");
  expect(input("Email")).not.toBeNull();
});

it("hides SSO and computer pairing during password recovery", async () => {
  await render();
  expect(button("Pair with computer")).toBeDefined();
  const forgot = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Forgot password?",
  )!;
  act(() => forgot.click());
  expect(button("Pair with computer")).toBeUndefined();
  expect(ssoButtons()).toHaveLength(0);
  expect(host.querySelector('input[type="password"]')).toBeNull();
  expect(host.querySelector('button[data-prominence="primary"]')?.textContent).toBe(
    "Send reset link",
  );
});

it("drops the code step when the server changes", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, emailCode: true });
  vi.mocked(sendSignInCode).mockResolvedValue();
  await render();
  await type(input("Email")!, "ada@example.test");
  await press("Continue");
  expect(button("Pair with computer")).toBeUndefined();
  expect(input("Code")).not.toBeNull();

  server.base = "https://other.invalid";
  await act(async () => server.refocus());
  expect(button("Pair with computer")).toBeUndefined();
  expect(input("Code")).toBeNull();
  expect(button("Continue")).toBeDefined();
});

it("ignores a code sent by the previous server", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, emailCode: true });
  vi.mocked(sendSignInCode).mockImplementation(async () => {
    server.base = "https://other.invalid";
  });
  await render();
  await type(input("Email")!, "ada@example.test");
  await press("Continue");
  expect(input("Code")).toBeNull();
});

it.each(["in", "up"])("signs in with an emailed code by default in %s mode", async (mode) => {
  route.mode = mode;
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, emailCode: true });
  vi.mocked(sendSignInCode).mockResolvedValue();
  vi.mocked(signInWithCode).mockResolvedValue();
  vi.mocked(rpc).mockResolvedValue({ needsSetup: false } as never);
  await render();
  expect(button("Use password")).toBeUndefined();
  if (mode === "up") await type(input("Name")!, "Ada");
  await type(input("Email")!, " ada@example.test ");
  await press("Continue");
  expect(sendSignInCode).toHaveBeenCalledWith("ada@example.test");
  expect(host.textContent).toContain("Check your email");

  const code = input("Code")!;
  expect(code.dataset.textContentType).toBe("oneTimeCode");
  expect(code.autocomplete).toBe("one-time-code");
  expect(code.inputMode).toBe("numeric");
  expect(code.maxLength).toBe(6);
  await type(code, "123 45");
  expect(signInWithCode).not.toHaveBeenCalled();
  await type(code, "123456");
  expect(signInWithCode).toHaveBeenCalledOnce();
  expect(signInWithCode).toHaveBeenCalledWith(
    "ada@example.test",
    "123456",
    mode === "up" ? "Ada" : undefined,
  );
  expect(router.replace).toHaveBeenCalledWith("/");
});

it("returns from the code step with the email kept", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, emailCode: true });
  vi.mocked(sendSignInCode).mockResolvedValue();
  await render();
  await type(input("Email")!, "ada@example.test");
  await press("Continue");
  await press("Back");
  expect(input("Code")).toBeNull();
  expect(input("Email")!.value).toBe("ada@example.test");
  await press("Continue");
  expect(sendSignInCode).toHaveBeenCalledTimes(2);
});

it("asks before a sign-in deletes the queue a rejected session kept", async () => {
  vi.mocked(confirmUnsentSendLoss).mockResolvedValue(false);
  vi.mocked(signIn).mockResolvedValue({ verificationRequired: false });
  await render();
  await type(input("Email")!, "ada@example.test");
  await type(input("Password")!, "example-password");
  await press("Sign in");
  expect(confirmUnsentSendLoss).toHaveBeenCalledExactlyOnceWith("sign-in");
  expect(signIn).not.toHaveBeenCalled();
  expect(router.replace).not.toHaveBeenCalled();

  vi.mocked(confirmUnsentSendLoss).mockResolvedValue(true);
  vi.mocked(rpc).mockResolvedValue({ needsSetup: false } as never);
  await press("Sign in");
  expect(signIn).toHaveBeenCalledExactlyOnceWith("ada@example.test", "example-password");
  expect(router.replace).toHaveBeenCalledWith("/");
});

it("asks an external sign-in before it deletes the kept queue", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, sso: exampleSso });
  vi.mocked(confirmUnsentSendLoss).mockResolvedValue(false);
  await render();
  await press("Continue with Example");
  expect(confirmUnsentSendLoss).toHaveBeenCalledExactlyOnceWith("sign-in");
  expect(continueWithSso).not.toHaveBeenCalled();
});

it("ignores a second tap while an external sign-in waits on the queue check", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, sso: exampleSso });
  const decide = deferred<boolean>();
  vi.mocked(confirmUnsentSendLoss).mockReturnValue(decide.promise);
  await render();
  const sso = ssoButtons()[0]!;
  await act(async () => sso.click());
  await act(async () => sso.click());
  expect(confirmUnsentSendLoss).toHaveBeenCalledOnce();

  await act(async () => decide.resolve(false));
  expect(continueWithSso).not.toHaveBeenCalled();
  expect(router.replace).not.toHaveBeenCalled();
  // Cancelling released the button, so a later attempt asks again.
  await press("Continue with Example");
  expect(confirmUnsentSendLoss).toHaveBeenCalledTimes(2);
});

it("signs in with a typed password and emails a code when it is blank", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, emailCode: true });
  vi.mocked(signIn).mockResolvedValue({ verificationRequired: false });
  vi.mocked(rpc).mockResolvedValue({ needsSetup: false } as never);
  await render();
  expect(button("Forgot password?")).toBeDefined();
  const primary = () => host.querySelector('button[data-prominence="primary"]')?.textContent;
  expect(primary()).toBe("Continue");
  await type(input("Email")!, "ada@example.test");
  await type(input("Password")!, "example-password");
  expect(primary()).toBe("Sign in");
  await press("Sign in");
  expect(signIn).toHaveBeenCalledWith("ada@example.test", "example-password");
  expect(sendSignInCode).not.toHaveBeenCalled();
});

it("verifies the code even if a password was typed while it was sent", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, emailCode: true });
  const sent = deferred();
  vi.mocked(sendSignInCode).mockReturnValue(sent.promise);
  vi.mocked(signInWithCode).mockResolvedValue();
  vi.mocked(rpc).mockResolvedValue({ needsSetup: false } as never);
  await render();
  await type(input("Email")!, "ada@example.test");
  await press("Continue");
  await type(input("Password")!, "example-password");
  await act(async () => sent.resolve());
  await type(input("Code")!, "123456");
  expect(signInWithCode).toHaveBeenCalledWith("ada@example.test", "123456", undefined);
  expect(signIn).not.toHaveBeenCalled();
});

it("keeps the password form without code sign-in", async () => {
  await render();
  expect(host.querySelector('input[type="password"]')).not.toBeNull();
  expect(button("Use password")).toBeUndefined();
  expect(button("Use email code")).toBeUndefined();
});

it("sends the code on the first Continue but never submits an unfinished code", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, emailCode: true });
  await render();
  await type(input("Email")!, "ada@example.test");
  expect(button("Continue")!.disabled).toBe(false);
  await press("Continue");
  expect(sendSignInCode).toHaveBeenCalledTimes(1);
  const code = input("Code")!;
  await type(code, "12345");
  expect(button("Continue")!.disabled).toBe(true);
  await act(async () => {
    code.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(signInWithCode).not.toHaveBeenCalled();
  expect(sendSignInCode).toHaveBeenCalledTimes(1);
});

it("opens the app after code sign-in without server setup", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, emailCode: true });
  vi.mocked(rpc).mockResolvedValue({ needsSetup: true } as never);
  await render();
  await type(input("Email")!, "ada@example.test");
  await press("Continue");
  await type(input("Code")!, "123456");
  expect(signInWithCode).toHaveBeenCalledWith("ada@example.test", "123456", undefined);
  expect(rpc).not.toHaveBeenCalledWith("integrationSetup/get");
  expect(router.replace).toHaveBeenCalledWith("/");
});

it("asks the signup survey before opening the app", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, emailCode: true });
  vi.mocked(rpc).mockResolvedValue({ needsSignupSurvey: true } as never);
  await render();
  await type(input("Email")!, "ada@example.test");
  await press("Continue");
  await type(input("Code")!, "123456");
  expect(rpc).toHaveBeenCalledWith("me", undefined, expect.anything());
  expect(router.replace).toHaveBeenCalledWith("/signup-survey");
});

function buttonNamed(label: string) {
  return [...host.querySelectorAll("button")].find((button) => button.textContent === label);
}

it("offers a secondary passkey sign-in only in sign-in mode on a supported server", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({
    ...capabilities,
    passkeyRpId: "example.invalid",
  });
  vi.mocked(passkeySignInAvailable).mockResolvedValue(true);
  vi.mocked(signInWithPasskey).mockResolvedValue(false);
  await render();
  const passkey = buttonNamed("Sign in with passkey")!;
  expect(passkeySignInAvailable).toHaveBeenLastCalledWith(
    expect.objectContaining({ passkeyRpId: "example.invalid" }),
  );
  expect(passkey.dataset.prominence).toBe("secondary");
  expectBefore(host.querySelector('button[data-prominence="primary"]')!, passkey);
  await act(async () => passkey.click());
  expect(signInWithPasskey).toHaveBeenCalledOnce();

  act(() => buttonNamed("Sign up")!.click());
  expect(buttonNamed("Sign in with passkey")).toBeUndefined();
});

it.each(["in", "up"])("offers passkey sign-in in the provider chooser in %s mode", async (mode) => {
  route.mode = mode;
  vi.mocked(passwordResetCapabilities).mockResolvedValue({
    ...capabilities,
    sso: exampleSso,
    passkeyRpId: "example.invalid",
  });
  vi.mocked(passkeySignInAvailable).mockResolvedValue(true);
  vi.mocked(signInWithPasskey).mockResolvedValue(false);
  await render();
  expectBefore(button("Continue with email")!, button("Continue with passkey")!);
  await press("Continue with passkey");
  expect(signInWithPasskey).toHaveBeenCalledOnce();

  await press("Continue with email");
  expect(button("Sign in with passkey")).toBeUndefined();
  await press("Back");
  expect(button("Continue with passkey")).toBeDefined();
});

it("asks the signup survey after an external sign-in creates the account", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({
    ...capabilities,
    passkeyRpId: "example.invalid",
  });
  vi.mocked(passkeySignInAvailable).mockResolvedValue(true);
  vi.mocked(signInWithPasskey).mockResolvedValue(true);
  vi.mocked(rpc).mockResolvedValue({ needsSignupSurvey: true } as never);
  await render();
  await act(async () => buttonNamed("Sign in with passkey")!.click());
  expect(router.replace).toHaveBeenCalledWith("/signup-survey");
});

it("hides passkey sign-in where the device or server cannot use it", async () => {
  await render();
  expect(buttonNamed("Sign in with passkey")).toBeUndefined();
});

it.each(["in", "up"])(
  "reveals and hides the password in %s mode without changing it",
  async (mode) => {
    route.mode = mode;
    await render();
    const password = input("Password")!;
    await type(password, "example-password");
    expect(password.type).toBe("password");
    expect(password.autocomplete).toBe(mode === "in" ? "current-password" : "new-password");

    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Show password"]')!.click(),
    );
    expect(password.type).toBe("text");
    expect(password.value).toBe("example-password");

    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Hide password"]')!.click(),
    );
    expect(password.type).toBe("password");
    expect(password.value).toBe("example-password");

    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Show password"]')!.click(),
    );
    // The last matching action switches modes rather than submitting the form.
    await act(async () =>
      [...host.querySelectorAll("button")]
        .findLast((button) => button.textContent === (mode === "in" ? "Sign up" : "Sign in"))!
        .click(),
    );
    expect(input("Password")!.type).toBe("password");
  },
);

it("hides a revealed password after switching servers", async () => {
  await render();
  await type(input("Password")!, "example-password");
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Show password"]')!.click(),
  );
  expect(input("Password")!.type).toBe("text");

  server.base = "https://other.invalid";
  await act(async () => server.refocus());
  expect(input("Password")!.type).toBe("password");
  expect(input("Password")!.value).toBe("example-password");
});

it.each(["in", "up"])(
  "returns to the pending share after password authentication (%s)",
  async (mode) => {
    route.mode = mode;
    route.waiting = true;
    vi.mocked(signUp).mockResolvedValue({ verificationRequired: false });
    await render();
    await type(input("Email")!, "share@example.test");
    await type(input("Password")!, "test-password-123");
    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[data-prominence="primary"]')!.click(),
    );
    expect(router.replace).toHaveBeenCalledWith("/share");
  },
);

it("returns to the pending share after SSO", async () => {
  route.waiting = true;
  vi.mocked(passwordResetCapabilities).mockResolvedValue({ ...capabilities, sso: exampleSso });
  vi.mocked(continueWithSso).mockResolvedValue(true);
  await render();
  await press("Continue with Example");
  expect(continueWithSso).toHaveBeenCalledWith("sign-in", "oidc");
  expect(router.replace).toHaveBeenCalledWith("/share");
});

it("returns an existing session to the pending share", async () => {
  route.waiting = true;
  vi.mocked(settledSessionToken).mockResolvedValueOnce("fake-session");
  await render();
  expect(route.redirect).toHaveBeenCalledWith("/share");
});

it("shows Forgot password? when email reset is disabled and explains why", async () => {
  vi.mocked(passwordResetCapabilities).mockResolvedValue({
    ...capabilities,
    passwordReset: false,
    resetUrl: null,
  });
  await render();
  const forgot = button("Forgot password?");
  expect(forgot).toBeDefined();
  act(() => forgot!.click());
  expect(host.textContent).toContain(
    "Password reset emails aren’t enabled on this server because outgoing email isn’t configured.",
  );
  expect(input("Email")).toBeNull();
  expect(button("Back to sign in")).toBeDefined();

  // Switching to a provider-only server leaves forgot mode so its sign-in button is reachable.
  vi.mocked(passwordResetCapabilities).mockResolvedValue({
    passwordAuth: false,
    passwordReset: false,
    resetUrl: null,
    sso: exampleSso,
  });
  server.base = "https://sso-only.invalid";
  await act(async () => server.refocus());
  expect(button("Continue with Example")).toBeDefined();
});
