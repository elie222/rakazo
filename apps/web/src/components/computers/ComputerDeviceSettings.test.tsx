// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { RakazoDesktop, UserDeviceList } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { QueryClient } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listUserDevices, removeUserDevice } from "../../lib/auth/user-devices";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";
import { rpc } from "../../lib/query/rpc";
import { ComputerDeviceSettings } from "./ComputerDeviceSettings";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", () => ({
  SectionHeading: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  toast: { error: toastError },
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  Label: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: Omit<ComponentProps<"input">, "onChange"> & {
    onCheckedChange: (checked: boolean) => void;
  }) => (
    <input
      type="checkbox"
      {...props}
      checked={checked}
      onChange={(event) => onCheckedChange(event.target.checked)}
    />
  ),
}));
vi.mock("../../lib/auth/user-devices", () => ({
  listUserDevices: vi.fn(),
  removeUserDevice: vi.fn(),
}));
vi.mock("../../lib/query/rpc", () => {
  const rpc = { me: vi.fn() };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const initialDocument = window.location.href;

function pointDocumentAt(url: string) {
  const dom = (globalThis as { jsdom?: { reconfigure: (settings: { url: string }) => void } })
    .jsdom;
  if (!dom) throw new Error("Expected the jsdom environment");
  dom.reconfigure({ url });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  // A failed read settles at once instead of retrying on the library's backoff.
  root = createRoot(host, new QueryClient({ defaultOptions: { queries: { retry: false } } }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete window.rakazoDesktop;
  if (window.location.href !== initialDocument) pointDocumentAt(initialDocument);
  vi.unstubAllGlobals();
});

const laptop = { deviceId: "d1", name: "Laptop", connected: true };
const desk = { deviceId: "d2", name: "Desk PC", connected: false };

function desktopWith(device: NonNullable<RakazoDesktop["device"]>) {
  window.rakazoDesktop = { platform: "darwin", device } as RakazoDesktop;
}

/** The web build compiles macros onto the real hook, which throws without this provider. */
async function renderSettings() {
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <ComputerDeviceSettings />
      </I18nProvider>,
    ),
  );
  // The device list arrives through the query cache, which notifies on a timer.
  await act(flush);
}

const listed = (
  devices: UserDeviceList["devices"],
  phones: UserDeviceList["phones"] = [],
): UserDeviceList => ({ devices, phones });

it("tells how to add a computer when there is none", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([]));
  await renderSettings();
  expect(host.textContent).toContain("Sign in to the desktop app");
});

it("waits for the device list before saying there is none", async () => {
  const list = deferred<Awaited<ReturnType<typeof listUserDevices>>>();
  vi.mocked(listUserDevices).mockReturnValue(list.promise);
  await renderSettings();
  expect(host.textContent).not.toContain("Sign in to the desktop app");
  await act(async () => list.resolve(listed([])));
  await act(flush);
  expect(host.textContent).toContain("Sign in to the desktop app");
});

it("says the devices could not be read and reads them again on Retry", async () => {
  vi.mocked(listUserDevices)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(listed([laptop]));
  await renderSettings();
  await vi.waitFor(() => expect(host.textContent).toContain("Could not load"));

  await act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Retry")?.click(),
  );
  await act(flush);
  await vi.waitFor(() => expect(host.textContent).toContain("LaptopConnected"));
  expect(host.textContent).not.toContain("Could not load");
});

it("lists computers with their status and removes one", async () => {
  vi.mocked(listUserDevices)
    .mockResolvedValueOnce(listed([laptop, desk]))
    .mockResolvedValueOnce(listed([laptop]));
  vi.mocked(removeUserDevice).mockResolvedValue();
  await renderSettings();
  expect(host.textContent).toContain("LaptopConnected");
  expect(host.textContent).toContain("Desk PCOffline");
  expect(host.querySelector("input")).toBeNull();

  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Remove Desk PC"]')?.click(),
  );
  expect(removeUserDevice).toHaveBeenCalledWith("d2");
  expect(host.textContent).not.toContain("Desk PC");
});

it("lists a paired phone beside the computers and removes it", async () => {
  vi.mocked(listUserDevices)
    .mockResolvedValueOnce(listed([], [{ deviceId: "p1", name: "Pixel 9" }]))
    .mockResolvedValueOnce(listed([]));
  vi.mocked(removeUserDevice).mockResolvedValue();
  await renderSettings();
  expect(host.textContent).toContain("Pixel 9Phone");
  expect(host.textContent).not.toContain("Sign in to the desktop app");

  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Remove Pixel 9"]')?.click(),
  );
  expect(removeUserDevice).toHaveBeenCalledWith("p1");
  await act(flush);
  expect(host.textContent).not.toContain("Pixel 9");
});

it("turns this computer on and off through the desktop app only", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([]));
  const state = { deviceId: null, name: "Laptop", allowed: false };
  const device = {
    state: vi.fn(async () => state),
    setAllowed: vi.fn(async (allowed: boolean) => {
      Object.assign(state, { allowed, deviceId: "d1" });
      return state;
    }),
  };
  desktopWith(device);
  await renderSettings();
  const toggle = host.querySelector<HTMLInputElement>('[data-testid="this-computer-toggle"]')!;
  expect(host.textContent).toContain("Let bots use this computer");
  expect(toggle.checked).toBe(false);

  vi.mocked(listUserDevices).mockResolvedValue(listed([laptop]));
  await act(async () => toggle.click());
  expect(device.setAllowed).toHaveBeenCalledWith(true);
  expect(toggle.checked).toBe(true);
  expect(host.textContent).toContain("LaptopConnected");
});

it("reports a failed removal", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([laptop]));
  vi.mocked(removeUserDevice).mockRejectedValue(new Error("Device is busy"));
  await renderSettings();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Remove Laptop"]')?.click(),
  );
  expect(toastError).toHaveBeenCalledWith("Device is busy");
  // The removal may still have happened, so the list is read again.
  await vi.waitFor(() => expect(vi.mocked(listUserDevices).mock.calls.length).toBeGreaterThan(1));
});

it("shows every connected computer as connected", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([laptop, { ...desk, connected: true }]));
  await renderSettings();
  expect(host.textContent).toContain("LaptopConnected");
  expect(host.textContent).toContain("Desk PCConnected");
});

it("stays off and reports it when turning this computer on fails", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([]));
  const device = {
    state: vi.fn(async () => ({ deviceId: null, name: "Laptop", allowed: false })),
    setAllowed: vi.fn(async () => {
      throw new Error("Could not pair this computer");
    }),
  };
  desktopWith(device);
  await renderSettings();
  const toggle = host.querySelector<HTMLInputElement>('[data-testid="this-computer-toggle"]')!;
  await act(async () => toggle.click());
  expect(device.setAllowed).toHaveBeenCalledWith(true);
  expect(toggle.checked).toBe(false);
  expect(toastError).toHaveBeenCalledWith("Could not pair this computer");
});

it("pairs the local server without changing where bots run, even if pairing becomes unavailable", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([]));
  vi.mocked(rpc.me).mockResolvedValue({
    canChooseHostComputer: true,
    computerHost: "docker",
  } as Awaited<ReturnType<typeof rpc.me>>);
  const computer = { managesHostChoice: true, requestAccess: vi.fn(), revokeAccess: vi.fn() };
  let allowed = false;
  const device = {
    state: vi.fn(async () => ({ allowed, deviceId: "local" })),
    setAllowed: async (value: boolean) => {
      allowed = value;
    },
  };
  window.rakazoDesktop = { platform: "darwin", computer, device } as unknown as RakazoDesktop;
  await renderSettings();
  const toggle = host.querySelector<HTMLInputElement>('[data-testid="this-computer-toggle"]')!;
  await act(async () => toggle.click());
  expect(allowed).toBe(true);
  device.state.mockRejectedValue(new Error("offline"));
  await act(async () => toggle.click());
  expect(allowed).toBe(false);
  expect(host.querySelector('[data-testid="this-computer-toggle"]')).toBeNull();
  expect(computer.requestAccess).not.toHaveBeenCalled();
  expect(computer.revokeAccess).not.toHaveBeenCalled();
});

it("offers no switch on a server that does not run bots on this computer", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([]));
  vi.mocked(rpc.me).mockResolvedValue({
    canChooseHostComputer: false,
    computerHost: null,
  } as Awaited<ReturnType<typeof rpc.me>>);
  window.rakazoDesktop = {
    platform: "darwin",
    computer: { managesHostChoice: true },
    device: { state: async () => null },
  } as unknown as RakazoDesktop;
  await renderSettings();
  expect(host.textContent).toContain("Sign in to the desktop app");
});

it("keeps the local switch when a later profile read fails", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([]));
  vi.mocked(rpc.me)
    .mockResolvedValueOnce({ canChooseHostComputer: true, computerHost: "this-mac" } as Awaited<
      ReturnType<typeof rpc.me>
    >)
    .mockRejectedValue(new Error("offline"));
  const computer = {
    managesHostChoice: true,
    requestAccess: vi.fn(async () => true),
    revokeAccess: vi.fn(async () => {
      throw new Error("Local server is unavailable");
    }),
    onConfigure: () => () => undefined,
  };
  window.rakazoDesktop = {
    platform: "darwin",
    computer,
    device: { state: async () => null, setAllowed: vi.fn() },
  } as unknown as RakazoDesktop;
  await renderSettings();
  await act(async () =>
    host.querySelector<HTMLInputElement>('[data-testid="this-computer-toggle"]')!.click(),
  );
  await act(flush);
  const toggle = host.querySelector<HTMLInputElement>('[data-testid="this-computer-toggle"]');
  expect(toggle?.checked).toBe(true);
  expect(toastError).toHaveBeenCalledWith("Local server is unavailable");
});

it("explains that plain HTTP does not pair this computer", async () => {
  pointDocumentAt("http://192.168.1.20:5173/");
  vi.mocked(listUserDevices).mockResolvedValue(listed([]));
  const setAllowed = vi.fn();
  desktopWith({ state: async () => null, setAllowed });
  await renderSettings();
  expect(host.querySelector('[data-testid="computer-devices"]')).not.toBeNull();
  expect(host.textContent).toContain("Plain HTTP does not pair");
  expect(host.querySelector('[data-testid="this-computer-toggle"]')).toBeNull();
  expect(setAllowed).not.toHaveBeenCalled();
});

it("explains plain HTTP next to another computer without a switch", async () => {
  pointDocumentAt("http://192.168.1.20:5173/");
  vi.mocked(listUserDevices).mockResolvedValue(listed([laptop]));
  const setAllowed = vi.fn();
  desktopWith({ state: async () => null, setAllowed });
  await renderSettings();
  expect(host.textContent).toContain("Plain HTTP does not pair");
  expect(host.textContent).toContain("LaptopConnected");
  expect(host.querySelector('[data-testid="this-computer-toggle"]')).toBeNull();
  expect(setAllowed).not.toHaveBeenCalled();
});

it("offers no pairing note in a browser on plain HTTP", async () => {
  pointDocumentAt("http://192.168.1.20:5173/");
  vi.mocked(listUserDevices).mockResolvedValue(listed([]));
  await renderSettings();
  expect(host.textContent).toContain("Sign in to the desktop app");
});

it("marks only the server-selected connected computer as bound", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(
    listed([
      { ...laptop, bound: false },
      { ...desk, connected: true, bound: true },
    ]),
  );
  await renderSettings();
  expect(host.textContent).toContain("LaptopConnected");
  expect(host.textContent).toContain("Desk PCBound to bots");
  expect(host.textContent?.match(/Bound to bots/g)).toHaveLength(1);
});

it("never marks an offline computer as bound", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([{ ...desk, bound: true }]));
  await renderSettings();
  expect(host.textContent).toContain("Desk PCOffline");
  expect(host.textContent).not.toContain("Bound to bots");
});

it("lists MCP servers approved on this computer and removes one", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([]));
  const removeLocalMcpServer = vi.fn(async () => undefined);
  desktopWith({
    state: async () => ({ deviceId: "d1", name: "Laptop", allowed: false }),
    setAllowed: async () => null,
    localMcpServers: vi
      .fn()
      .mockResolvedValueOnce([{ id: "server-1", name: "Demo" }])
      .mockResolvedValue([]),
    removeLocalMcpServer,
  });
  await renderSettings();
  await vi.waitFor(() => expect(host.textContent).toContain("DemoMCP server on this computer"));
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Remove Demo"]')?.click(),
  );
  expect(removeLocalMcpServer).toHaveBeenCalledWith("server-1");
  await act(flush);
  expect(host.textContent).not.toContain("Demo");
});

it("shows an MCP server a bot connects while Settings is open", async () => {
  vi.mocked(listUserDevices).mockResolvedValue(listed([]));
  let changed = () => {};
  desktopWith({
    state: async () => ({ deviceId: "d1", name: "Laptop", allowed: false }),
    setAllowed: async () => null,
    localMcpServers: vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ id: "server-1", name: "Demo" }]),
    onLocalMcpChange: (listener) => {
      changed = listener;
      return () => undefined;
    },
  });
  await renderSettings();
  expect(host.textContent).not.toContain("Demo");
  await act(async () => changed());
  await act(flush);
  await vi.waitFor(() => expect(host.textContent).toContain("Demo"));
});
