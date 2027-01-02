// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { DesktopPhoneAccessState, RakazoDesktop } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";
import { PhonePairingSettings } from "./PhonePairingSettings";

const toastSuccess = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
const copyText = vi.hoisted(() => vi.fn(async () => true));

let currentToggleChange: ((next: string[]) => void) | undefined;

vi.mock("@rakazo/ui-web", () => ({
  SectionHeading: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  toast: { success: toastSuccess, error: toastError },
  useCopyText: () => [false, copyText],
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  Input: ({ size: _size, ...props }: Omit<ComponentProps<"input">, "size"> & { size?: string }) => (
    <input {...props} />
  ),
  FieldError: ({ children }: { children?: ReactNode }) => <p role="alert">{children}</p>,
  ToggleGroup: ({
    children,
    value,
    onValueChange,
    "aria-label": ariaLabel,
  }: {
    children?: ReactNode;
    value?: string[];
    onValueChange?: (next: string[]) => void;
    "aria-label"?: string;
  }) => {
    currentToggleChange = onValueChange;
    return (
      <fieldset aria-label={ariaLabel} data-value={value?.[0] ?? ""}>
        {children}
      </fieldset>
    );
  },
  ToggleGroupItem: ({
    value,
    children,
    disabled,
  }: {
    value: string;
    children?: ReactNode;
    disabled?: boolean;
  }) => (
    <button
      type="button"
      data-toggle-value={value}
      disabled={disabled}
      onClick={() => currentToggleChange?.([value])}
    >
      {children}
    </button>
  ),
  Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

const listPairedPhones = vi.hoisted(() => vi.fn());
const createPhonePairingCode = vi.hoisted(() => vi.fn());
const revokePairedPhone = vi.hoisted(() => vi.fn());
const revokeAllPairedPhones = vi.hoisted(() => vi.fn());

vi.mock("../../lib/auth/phone-pairing", () => ({
  listPairedPhones,
  createPhonePairingCode,
  revokePairedPhone,
  revokeAllPairedPhones,
}));

function setDesktop(phoneAccess: RakazoDesktop["phoneAccess"]) {
  (window as { rakazoDesktop?: Partial<RakazoDesktop> }).rakazoDesktop = phoneAccess
    ? { phoneAccess }
    : undefined;
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("PhonePairingSettings", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    i18n.load("en", {});
    i18n.activate("en");
    container = document.createElement("div");
    document.body.appendChild(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container, queryClient);
    toastSuccess.mockReset();
    toastError.mockReset();
    listPairedPhones.mockReset().mockResolvedValue([]);
    createPhonePairingCode.mockReset();
    revokePairedPhone.mockReset().mockResolvedValue(undefined);
    revokeAllPairedPhones.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setDesktop(undefined);
  });

  it("stays hidden when not connected to This computer", async () => {
    setDesktop({ state: async () => null, update: async () => null });
    await act(async () => {
      root.render(
        <I18nProvider i18n={i18n}>
          <PhonePairingSettings />
        </I18nProvider>,
      );
      await flush();
    });
    expect(container.querySelector("[data-testid='phone-pairing-settings']")).toBeNull();
  });

  it("enables LAN access, opens a pairing QR dialog, and revokes paired phones", async () => {
    let current: DesktopPhoneAccessState = {
      mode: "off",
      reachableOrigin: null,
      lanOrigin: "http://192.168.1.25:45173",
      httpsOrigin: null,
      localPort: 45173,
    };
    const update = vi.fn(async (config) => {
      current =
        config.mode === "lan"
          ? { ...current, mode: "lan", reachableOrigin: current.lanOrigin }
          : config.mode === "https"
            ? {
                ...current,
                mode: "https",
                httpsOrigin: config.origin,
                reachableOrigin: config.origin,
              }
            : { ...current, mode: "off", reachableOrigin: null };
      return current;
    });
    setDesktop({ state: async () => current, update });
    listPairedPhones.mockResolvedValue([
      {
        sessionId: "sess-1",
        deviceName: "iPhone 16",
        createdAt: "2026-12-08T10:00:00.000Z",
        updatedAt: "2026-12-08T10:00:00.000Z",
        ipAddress: "192.168.1.88",
      },
    ]);
    createPhonePairingCode.mockResolvedValue({
      code: "a".repeat(43),
      expiresAt: "2026-12-08T10:05:00.000Z",
    });

    await act(async () => {
      root.render(
        <I18nProvider i18n={i18n}>
          <PhonePairingSettings />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await flush();
    });

    // Switch to Same network.
    const lanButton = container.querySelector("[data-toggle-value='lan']") as HTMLButtonElement;
    expect(lanButton).not.toBeNull();
    await act(async () => {
      lanButton.click();
    });
    await act(async () => {
      await flush();
    });
    expect(update).toHaveBeenCalledWith({ mode: "lan" });

    // Open Pair phone dialog and verify QR code renders.
    const pairButton = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Pair phone"),
    );
    expect(pairButton).toBeTruthy();
    await act(async () => {
      pairButton!.click();
    });
    await act(async () => {
      await flush();
    });
    expect(container.querySelector("[role='dialog']")).not.toBeNull();
    expect(container.querySelector("svg[aria-label='Phone pairing QR code']")).not.toBeNull();

    // Revoke paired phone.
    const revokeBtn = container.querySelector(
      "button[aria-label='Disconnect iPhone 16']",
    ) as HTMLButtonElement;
    await act(async () => {
      revokeBtn.click();
    });
    await act(async () => {
      await flush();
    });
    expect(revokePairedPhone).toHaveBeenCalledWith("sess-1");

    // Turning access off revokes all paired phones and resets to loopback-only.
    const offButton = container.querySelector("[data-toggle-value='off']") as HTMLButtonElement;
    await act(async () => {
      offButton.click();
    });
    await act(async () => {
      await flush();
    });
    expect(revokeAllPairedPhones).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenLastCalledWith({ mode: "off" });
  });
});
