// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import type { LocalComputerSize as LocalComputerSizeValue } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import type { QueryKey } from "@tanstack/react-query";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { computerUpdates } from "../../lib/computers/computer-updates";
import { spaceQueries } from "../../lib/query/query";
import { BotComputerSize, LocalComputerSize } from "./LocalComputerSize";

const localComputers = vi.hoisted(() => ({ size: { get: vi.fn(), set: vi.fn() } }));
const computer = vi.hoisted(() => ({ localSize: { get: vi.fn(), set: vi.fn() } }));
vi.mock("../../lib/query/rpc", () => {
  const rpc = { localComputers, computer, bots: { getAccess: vi.fn() } };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});
const toastError = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/ui-web", () => ({
  toast: { error: toastError },
  SectionHeading: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  Label: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Switch: () => null,
  Button: ({
    size: _size,
    variant: _variant,
    ...props
  }: ComponentProps<"button"> & {
    size?: string;
    variant?: string;
  }) => <button {...props} />,
  cn: (...names: unknown[]) => names.filter(Boolean).join(" "),
  Field: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  FieldLabel: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  OptionSelect: ({
    value,
    options,
    disabled,
    onValueChange,
    "aria-label": ariaLabel,
  }: {
    value: string;
    options: Array<{ value: string; label: string }>;
    disabled: boolean;
    onValueChange: (value: string) => void;
    "aria-label": string;
  }) => (
    <select
      aria-label={ariaLabel}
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

const options = {
  memoryGb: [2, 4, 6],
  cpus: [1, 2, 4],
  defaults: { memoryGb: 2, cpus: 2 },
};
let saved: LocalComputerSizeValue;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  notifyManager.setScheduler((callback) => callback());
  saved = { memoryGb: null, cpus: null };
  localComputers.size.get.mockImplementation(async () => ({ saved, options }));
  localComputers.size.set.mockImplementation(async (value: Partial<LocalComputerSizeValue>) => {
    saved = { ...saved, ...value };
    return { ok: true };
  });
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

async function render(screen = <LocalComputerSize />) {
  await act(async () => {
    root.render(<QueryClientProvider client={client}>{screen}</QueryClientProvider>);
  });
  await act(flush);
}
function select(
  label: "Memory per computer" | "CPUs per computer" | "Computer memory" | "Computer CPUs",
) {
  const control = host.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`);
  if (!control) throw new Error(`Missing ${label}`);
  return control;
}
const shown = (label: Parameters<typeof select>[0]) =>
  select(label).selectedOptions[0]?.textContent;
async function choose(label: Parameters<typeof select>[0], value: string) {
  const control = select(label);
  await act(async () => {
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(flush);
}

it("stays hidden where bots have no computer to size", async () => {
  localComputers.size.get.mockResolvedValue(null);
  await render();
  expect(host.innerHTML).toBe("");
});

it("offers the server's sizes after its default", async () => {
  localComputers.size.get.mockResolvedValue({
    saved,
    options: { ...options, defaults: { memoryGb: 2, cpus: null } },
  });
  await render();
  expect([...select("Memory per computer").options].map((option) => option.textContent)).toEqual([
    "Default (2 GB)",
    "2 GB",
    "4 GB",
    "6 GB",
  ]);
  expect([...select("CPUs per computer").options].map((option) => option.textContent)).toEqual([
    "Default",
    "1",
    "2",
    "4",
  ]);
});

it("saves only the value chosen, and says when it applies", async () => {
  saved = { memoryGb: null, cpus: 4 };
  const saving = deferred<{ ok: true }>();
  localComputers.size.set.mockReturnValueOnce(saving.promise);
  await render();
  await choose("Memory per computer", "4");
  expect(localComputers.size.set).toHaveBeenCalledWith({ memoryGb: 4 });
  expect(shown("Memory per computer")).toBe("4 GB");
  expect(select("Memory per computer").disabled).toBe(true);
  expect(select("CPUs per computer").disabled).toBe(true);
  expect(host.querySelector('[role="status"]')).toBeNull();

  saved = { memoryGb: 4, cpus: 4 };
  await act(async () => saving.resolve({ ok: true }));
  await act(flush);
  expect(select("CPUs per computer").disabled).toBe(false);
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Applies on next start.");

  await choose("CPUs per computer", "default");
  expect(localComputers.size.set).toHaveBeenLastCalledWith({ cpus: null });
});

it("goes back to the saved size when a save fails", async () => {
  localComputers.size.set.mockRejectedValueOnce(new Error("offline"));
  await render();
  await choose("Memory per computer", "4");
  expect(shown("Memory per computer")).toBe("Default (2 GB)");
  expect(toastError).toHaveBeenCalledOnce();
  expect(host.querySelector('[role="status"]')).toBeNull();
});

const bot = { id: "bot-1", computerMode: "dedicated", conversationMode: "shared" } as const;
const access: QueryKey = spaceQueries(null, null).bots.getAccess.queryKey({
  input: { botId: "bot-1" },
});

it("shows the size another editor of the bot just saved", async () => {
  computer.localSize.get.mockResolvedValueOnce({ saved, options });
  await render(<BotComputerSize bot={bot} />);
  client.setQueryData(access, {});
  computer.localSize.get.mockResolvedValueOnce({ saved: { memoryGb: 4, cpus: null }, options });
  await act(async () => computerUpdates.signalled());
  await act(flush);
  expect(shown("Computer memory")).toBe("4 GB");
  expect(client.getQueryState(access)?.isInvalidated).toBe(true);
});

it("saves a bot's own computer size for that bot", async () => {
  computer.localSize.get.mockResolvedValue({ saved, options });
  computer.localSize.set.mockResolvedValue({ ok: true });
  await render(<BotComputerSize bot={bot} />);
  client.setQueryData(access, {});
  await choose("Computer memory", "4");
  expect(client.getQueryState(access)?.isInvalidated).toBe(true);
  expect(computer.localSize.set).toHaveBeenCalledWith({ botId: "bot-1", memoryGb: 4 });
  expect(localComputers.size.set).not.toHaveBeenCalled();
});
