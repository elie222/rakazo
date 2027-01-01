// @vitest-environment ctrl-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ redeem: vi.fn(), sendOtp: vi.fn() }));

vi.mock("@rakazo/ui-web", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
  Field: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  FieldLabel: ({ children, htmlFor }: ComponentProps<"label">) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Input: (props: ComponentProps<"input">) => <input {...props} />,
}));
vi.mock("../../components/account/EmailCodeInput", () => ({
  EMAIL_CODE_LENGTH: 6,
  EmailCodeInput: () => <input aria-label="Code" />,
}));
vi.mock("./Auth", () => ({
  submitClass: "",
  AuthFrame: ({
    title,
    onSubmit,
    children,
  }: {
    title: ReactNode;
    onSubmit: (event: React.FormEvent) => void;
    children: ReactNode;
  }) => (
    <form onSubmit={onSubmit}>
      <h1>{title}</h1>
      {children}
    </form>
  ),
}));
vi.mock("../../lib/auth/auth", () => ({
  authClient: {
    useSession: () => ({ data: { user: { email: "user@example.test", emailVerified: false } } }),
    emailOtp: { sendVerificationOtp: api.sendOtp },
    signIn: { emailOtp: vi.fn() },
  },
}));
vi.mock("../../lib/query/rpc", () => {
  const rpc = { billing: { redeemCreditCode: api.redeem } };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});
vi.mock("../../lib/query/query", async (importOriginal) => ({
  ...(await importOriginal<typeof Query>()),
  useSpaceQueries: () => ({ billing: { status: { key: () => ["billing"] } } }),
}));

import type * as Query from "../../lib/query/query";
import { RedeemPage } from "./Redeem";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("opens the email code step without showing the unverified refusal as an error", async () => {
  api.redeem.mockRejectedValue(
    Object.assign(new Error("Verify your email first"), {
      code: "CREDIT_CODE_EMAIL_UNVERIFIED",
    }),
  );
  api.sendOtp.mockResolvedValue({ error: null });
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <RedeemPage />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  const field = host.querySelector<HTMLInputElement>("#redeem-code");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      field,
      "GIFT-CODE",
    );
    field?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => field?.form?.requestSubmit());

  await vi.waitFor(() => expect(host.textContent).toContain("Check your email"));
  expect(api.sendOtp).toHaveBeenCalledWith({ email: "user@example.test", type: "sign-in" });
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
