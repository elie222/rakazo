// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import type { ComputerSizeSetting } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spaceQueries } from "../../lib/query/query";
import { CloudComputerSizes, ComputerSizeRow, useCloudComputers } from "./CloudComputerSizes";

const cloudComputers = vi.hoisted(() => ({ size: { get: vi.fn(), set: vi.fn() } }));
vi.mock("@lingui/react/macro", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../lib/query/rpc", () => {
  const rpc = { cloudComputers };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});
const toastError = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", () => ({
  toast: { error: toastError },
  Button: ({
    size: _size,
    variant: _variant,
    ...props
  }: ComponentProps<"button"> & {
    size?: string;
    variant?: string;
  }) => <button {...props} />,
  OptionSelect: ({
    value,
    options,
    disabled,
    onValueChange,
    "data-testid": testId,
  }: {
    value: string;
    options: Array<{ value: string; label: string }>;
    disabled: boolean;
    onValueChange: (value: string) => void;
    "data-testid": string;
  }) => (
    <select
      aria-label={testId}
      data-testid={testId}
      disabled={disabled}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

const account: ComputerSizeSetting = {
  savedSize: "standard",
  size: "standard",
  available: ["standard", "large"],
  canManage: true,
};
const space: ComputerSizeSetting = { ...account, savedSize: null, size: null };
const key = (scope: "account" | "space") =>
  spaceQueries(null, null).cloudComputers.size.get.queryKey({ input: { scope } });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  notifyManager.setScheduler((callback) => callback());
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  client.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function SpaceSize() {
  const { data } = useCloudComputers("space");
  return data ? <ComputerSizeRow scope="space" setting={data} /> : null;
}

async function render(ui: ReactNode = <CloudComputerSizes />) {
  await act(async () => {
    root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  });
  await act(flush);
}
function select(scope: "account" | "space") {
  return host.querySelector<HTMLSelectElement>(`[data-testid="computer-size-${scope}"]`);
}

async function choose(value: string, scope: "account" | "space" = "account") {
  const control = select(scope);
  if (!control) throw new Error("Missing computer size");
  await act(async () => {
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(flush);
}

it("keeps a confirmed size when the setting cannot refresh", async () => {
  cloudComputers.size.get.mockResolvedValueOnce(account).mockRejectedValue(new Error("offline"));
  cloudComputers.size.set.mockResolvedValue({ ok: true });
  await render();
  expect(select("account")?.value).toBe("standard");
  await choose("large");

  expect(cloudComputers.size.set).toHaveBeenCalledWith({ scope: "account", size: "large" });
  expect(cloudComputers.size.get).toHaveBeenCalledTimes(2);
  expect(select("account")?.value).toBe("large");
  expect(client.getQueryData(key("account"))?.savedSize).toBe("large");
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Applies on next start.");
  expect(toastError).not.toHaveBeenCalled();
});

it("leaves the previous size and shows the error when the save fails", async () => {
  cloudComputers.size.get.mockResolvedValue(account);
  cloudComputers.size.set.mockRejectedValue({ code: "INTERNAL_SERVER_ERROR" });
  await render();
  await choose("large");

  expect(cloudComputers.size.get).toHaveBeenCalledOnce();
  expect(select("account")?.value).toBe("standard");
  expect(client.getQueryData(key("account"))).toEqual(account);
  expect(toastError).toHaveBeenCalledWith("Could not change computer size");
  expect(host.querySelector('[role="status"]')).toBeNull();
});

it("keeps the effective size allowed by a newer read while remembering the confirmed choice", async () => {
  const saving = deferred<{ ok: true }>();
  const refreshed: ComputerSizeSetting = { ...account, available: ["standard"] };
  cloudComputers.size.get
    .mockResolvedValueOnce(account)
    .mockResolvedValueOnce(refreshed)
    .mockRejectedValue(new Error("offline"));
  cloudComputers.size.set.mockReturnValue(saving.promise);
  await render();
  await choose("large");
  await act(async () => client.invalidateQueries({ queryKey: key("account") }));
  await act(async () => saving.resolve({ ok: true }));
  await act(flush);

  expect(cloudComputers.size.get).toHaveBeenCalledTimes(3);
  expect(client.getQueryData(key("account"))?.available).toEqual(["standard"]);
  expect(client.getQueryData(key("account"))?.savedSize).toBe("large");
  expect(select("account")?.value).toBe("standard");
});

it("lets a Space follow the account until changed, and go back to it", async () => {
  cloudComputers.size.get.mockResolvedValueOnce(space).mockRejectedValue(new Error("offline"));
  cloudComputers.size.set.mockResolvedValue({ ok: true });
  await render(<SpaceSize />);
  expect(select("space")?.selectedOptions[0]?.textContent).toBe("Same as yours");

  await choose("large", "space");
  expect(cloudComputers.size.set).toHaveBeenLastCalledWith({ scope: "space", size: "large" });
  expect(select("space")?.value).toBe("large");

  await choose("account", "space");
  expect(cloudComputers.size.set).toHaveBeenLastCalledWith({ scope: "space", size: null });
  expect(select("space")?.selectedOptions[0]?.textContent).toBe("Same as yours");
});

it("lets a Space whose computer kept its own size go back to the account's", async () => {
  cloudComputers.size.get.mockResolvedValue({ ...space, size: "large" });
  cloudComputers.size.set.mockResolvedValue({ ok: true });
  await render(<SpaceSize />);
  expect(select("space")?.value).toBe("large");

  await choose("account", "space");
  expect(cloudComputers.size.set).toHaveBeenCalledWith({ scope: "space", size: null });
});
