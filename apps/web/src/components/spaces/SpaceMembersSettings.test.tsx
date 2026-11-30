// @vitest-environment jsdom
import type { SpaceMembers } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryUserProvider } from "../../lib/query/query";
import { SpaceMembersSettings } from "./SpaceMembersSettings";

const { rpc, toast } = vi.hoisted(() => ({
  rpc: {
    spaces: {
      members: { list: vi.fn(), add: vi.fn(), remove: vi.fn(), leave: vi.fn() },
      invites: { create: vi.fn(), cancel: vi.fn() },
    },
  },
  toast: vi.fn(),
}));

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@rakazo/ui-web", () => {
  const Plain = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const PlainButton = ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  );
  return {
    AlertDialog: Plain,
    AlertDialogAction: PlainButton,
    AlertDialogCancel: PlainButton,
    AlertDialogContent: Plain,
    AlertDialogFooter: Plain,
    AlertDialogHeader: Plain,
    AlertDialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Badge: Plain,
    Button: PlainButton,
    DropdownMenu: Plain,
    DropdownMenuContent: Plain,
    DropdownMenuItem: PlainButton,
    DropdownMenuSeparator: () => null,
    DropdownMenuTrigger: () => null,
    InputGroup: Plain,
    InputGroupAddon: Plain,
    InputGroupButton: PlainButton,
    InputGroupInput: (props: ComponentProps<"input">) => <input {...props} />,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    toast,
    // The real one also tries the desktop bridge and a selection; here only the browser's copy.
    writeClipboard: async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
  };
});
vi.mock("../../lib/query/space-rpc", () => ({
  useSpaceRpc: () => rpc,
  useBoundSpaceId: () => undefined,
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc,
  rpcForSpace: () => rpc,
  createSpaceRpc: () => rpc,
  selectedSpaceId: () => selectedSpace.id,
}));

const owner = {
  userId: "user-owner",
  name: "Ada Lovelace",
  email: "ada@example.test",
  image: null,
  role: "owner" as const,
};
const member = {
  userId: "user-member",
  name: "Bob Stone",
  email: "bob@example.test",
  image: null,
  role: "member" as const,
};
const space = { id: "space-shared", name: "Home" };
const otherSpace = { id: "space-other", name: "Work" };
/** What the server answers once an email invitation is on its way. */
const invitation = {
  url: "https://rakazo.example/invite/token-6",
  expiresAt: new Date().toISOString(),
  emailed: true,
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
/** Lives as long as one signed-in session, so a Space switched away keeps what it holds. */
let client: QueryClient;
/** The Space the mocked RPC layer reports as selected, moved together with the screen's Space. */
let selectedSpace = space;
let userId: string | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  selectedSpace = space;
  userId = null;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function buttonNamed(label: string) {
  return [...host.querySelectorAll("button")].find((button) => button.textContent === label);
}

/** Types into the email field as a person would, so React sees the change. */
async function type(text: string) {
  const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function settings(
  shown = space,
  session = client,
  onLeft: (activeSpaceId: string) => void = vi.fn(),
) {
  return (
    <QueryClientProvider client={session}>
      <QueryUserProvider value={userId}>
        <SpaceMembersSettings space={shown} onLeft={onLeft} />
      </QueryUserProvider>
    </QueryClientProvider>
  );
}

async function renderWith(members: SpaceMembers, onLeft = vi.fn()) {
  rpc.spaces.members.list.mockResolvedValue(members);
  await act(async () => root.render(settings(space, client, onLeft)));
  await vi.waitFor(() => expect(host.querySelector('ul[aria-label="Members"]')).not.toBeNull());
  return onLeft;
}

/** Opens another Space on the same client, the way switching Spaces in the shell does. */
async function show(shown: { id: string; name: string }) {
  selectedSpace = shown;
  await act(async () => root.render(settings(shown, client)));
  await vi.waitFor(() => expect(host.querySelector('ul[aria-label="Members"]')).not.toBeNull());
}

async function reopen(shown = space, session = client) {
  await act(async () => root.render(null));
  await act(async () => root.render(settings(shown, session)));
  await vi.waitFor(() => expect(host.querySelector('ul[aria-label="Members"]')).not.toBeNull());
}

async function sendEmailInvitation() {
  const sending = deferred<typeof invitation>();
  rpc.spaces.invites.create.mockReturnValue(sending.promise);
  await act(async () => buttonNamed("Invite by email")?.click());
  await type("dee@example.test");
  await act(async () => buttonNamed("Invite")?.click());
  expect(rpc.spaces.invites.create).toHaveBeenCalledWith({
    spaceId: space.id,
    email: "dee@example.test",
  });
  return sending;
}

it("lets the owner invite and remove members but not leave", async () => {
  await renderWith({ spaceName: "Home", members: [owner, member], canManage: true });
  expect(buttonNamed("Cancel open invites")).toBeUndefined();
  expect(rpc.spaces.members.list).toHaveBeenCalledWith({ spaceId: space.id }, expect.anything());
  const rows = [...host.querySelectorAll('ul[aria-label="Members"] > li')];
  expect(rows.map((row) => row.textContent)).toEqual([
    "AAda LovelaceOwnerada@example.test",
    "BBob Stonebob@example.testRemove",
  ]);
  expect(buttonNamed("Copy invite link")).toBeTruthy();
  expect(buttonNamed("Leave space")).toBeUndefined();
});

it("a member cannot invite or remove, and leaves after confirming", async () => {
  const onLeft = await renderWith({
    spaceName: "Home",
    members: [owner, member],
    canManage: false,
  });
  expect(buttonNamed("Copy invite link")).toBeUndefined();
  expect(buttonNamed("Invite by email")).toBeUndefined();
  expect(buttonNamed("Remove")).toBeUndefined();

  rpc.spaces.members.leave.mockResolvedValue({ ok: true, activeSpaceId: "space-own" });
  await act(async () => buttonNamed("Leave space")?.click());
  expect(host.querySelector("h2")?.textContent).toBe("Leave Home?");
  expect(rpc.spaces.members.leave).not.toHaveBeenCalled();
  await act(async () => buttonNamed("Leave")?.click());
  expect(rpc.spaces.members.leave).toHaveBeenCalledWith({ spaceId: space.id });
  await vi.waitFor(() => expect(onLeft).toHaveBeenCalledWith("space-own"));
});

it("copies a new invite link, and shows it only when copying fails", async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await renderWith({ spaceName: "Home", members: [owner], canManage: true });
  rpc.spaces.invites.create.mockResolvedValue({
    url: "https://rakazo.example/invite/token-1",
    expiresAt: new Date().toISOString(),
  });
  const linkField = () => host.querySelector<HTMLInputElement>('input[aria-label="Invite link"]');

  await act(async () => buttonNamed("Copy invite link")?.click());
  expect(rpc.spaces.invites.create).toHaveBeenCalledWith({ spaceId: space.id });
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("Invite link copied"));
  expect(writeText).toHaveBeenCalledWith("https://rakazo.example/invite/token-1");
  expect(linkField()).toBeNull();

  writeText.mockRejectedValueOnce(new Error("denied"));
  await act(async () => buttonNamed("Copy invite link")?.click());
  await vi.waitFor(() => expect(linkField()?.value).toBe("https://rakazo.example/invite/token-1"));
  expect(linkField()?.readOnly).toBe(true);
});

it("cancels open invite links only when there are some", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 2 });
  rpc.spaces.invites.cancel.mockResolvedValue({ ok: true });
  rpc.spaces.members.list.mockResolvedValue({
    spaceName: "Home",
    members: [owner],
    canManage: true,
    openInvites: 0,
  });
  await act(async () => buttonNamed("Cancel open invites")?.click());
  expect(rpc.spaces.invites.cancel).toHaveBeenCalledWith({ spaceId: space.id });
  await vi.waitFor(() => expect(buttonNamed("Cancel open invites")).toBeUndefined());
});

it("holds Cancel open invites while an email invitation is still sending", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
  const sending = await sendEmailInvitation();
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(true);

  await act(async () => sending.resolve(invitation));
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("Invitation sent"));
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(false);
});

it("holds inviting while cancelling open invites is still running", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
  await act(async () => buttonNamed("Invite by email")?.click());
  await type("dee@example.test");
  const running = deferred<{ ok: true }>();
  rpc.spaces.invites.cancel.mockReturnValue(running.promise);

  await act(async () => buttonNamed("Cancel open invites")?.click());
  expect(rpc.spaces.invites.cancel).toHaveBeenCalledWith({ spaceId: space.id });
  // A fresh invite would be deleted by the cancel still in flight.
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(true);
  expect(buttonNamed("Copy invite link")?.disabled).toBe(true);
  expect(buttonNamed("Invite by email")?.disabled).toBe(true);
  expect(buttonNamed("Invite")?.disabled).toBe(true);

  rpc.spaces.members.list.mockResolvedValue({
    spaceName: "Home",
    members: [owner],
    canManage: true,
    openInvites: 0,
  });
  await act(async () => running.resolve({ ok: true }));
  await vi.waitFor(() => expect(buttonNamed("Copy invite link")?.disabled).toBe(false));
  expect(buttonNamed("Invite by email")?.disabled).toBe(false);
  expect(buttonNamed("Invite")?.disabled).toBe(false);
});

it("sends no email invitation from a form asked to submit while cancelling open invites runs", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
  await act(async () => buttonNamed("Invite by email")?.click());
  await type("dee@example.test");
  const running = deferred<{ ok: true }>();
  rpc.spaces.invites.cancel.mockReturnValue(running.promise);
  await act(async () => buttonNamed("Cancel open invites")?.click());
  expect(buttonNamed("Invite")?.disabled).toBe(true);

  // A held button stops a person, but nothing stops the form itself from being submitted.
  const form = host.querySelector("form")!;
  await act(async () =>
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(rpc.spaces.invites.create).not.toHaveBeenCalled();
});

const outcomes = [
  ["arrives", (sending: Deferred<typeof invitation>) => sending.resolve(invitation)],
  ["fails", (sending: Deferred<typeof invitation>) => sending.reject(new Error("mailer down"))],
] as const;

it.each(outcomes)(
  "keeps Cancel open invites held after the Space is reopened until the email invitation being sent %s",
  async (_outcome, end) => {
    await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
    const sending = await sendEmailInvitation();

    await reopen();
    // The screen that sent it is gone, but its request is not: cancelling now would delete
    // the invite before its email arrived.
    expect(buttonNamed("Cancel open invites")?.disabled).toBe(true);

    await act(async () => end(sending));
    expect(buttonNamed("Cancel open invites")?.disabled).toBe(false);
  },
);

it("keeps inviting held after the Space is reopened until cancelling open invites ends", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
  const running = deferred<{ ok: true }>();
  rpc.spaces.invites.cancel.mockReturnValue(running.promise);
  await act(async () => buttonNamed("Cancel open invites")?.click());
  expect(rpc.spaces.invites.cancel).toHaveBeenCalledWith({ spaceId: space.id });

  await reopen();
  // A fresh invite would be deleted by the cancel still in flight.
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(true);
  expect(buttonNamed("Copy invite link")?.disabled).toBe(true);
  expect(buttonNamed("Invite by email")?.disabled).toBe(true);

  rpc.spaces.members.list.mockResolvedValue({
    spaceName: "Home",
    members: [owner],
    canManage: true,
    openInvites: 0,
  });
  await act(async () => running.resolve({ ok: true }));
  expect(buttonNamed("Copy invite link")?.disabled).toBe(false);
  expect(buttonNamed("Invite by email")?.disabled).toBe(false);
  // With nothing left to cancel, the item goes away.
  await vi.waitFor(() => expect(buttonNamed("Cancel open invites")).toBeUndefined());
});

it("keeps Cancel open invites held after the Space is reopened until the last of two invites being created ends", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
  const linking = deferred<typeof invitation>();
  const emailing = deferred<typeof invitation>();
  rpc.spaces.invites.create.mockImplementation((ask: { spaceId: string; email?: string }) =>
    ask.email ? emailing.promise : linking.promise,
  );
  await act(async () => buttonNamed("Copy invite link")?.click());
  await act(async () => buttonNamed("Invite by email")?.click());
  await type("dee@example.test");
  await act(async () => buttonNamed("Invite")?.click());
  expect(rpc.spaces.invites.create).toHaveBeenCalledTimes(2);

  await reopen();
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(true);
  await act(async () => linking.resolve(invitation));
  // The email invitation is still on its way.
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(true);
  await act(async () => emailing.resolve(invitation));
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(false);
});

it("holds only the Space whose email invitation is being sent, so another Space's invites stay free", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
  const sending = await sendEmailInvitation();

  await reopen(otherSpace);
  rpc.spaces.invites.cancel.mockResolvedValue({ ok: true });
  expect(buttonNamed("Copy invite link")?.disabled).toBe(false);
  expect(buttonNamed("Invite by email")?.disabled).toBe(false);
  await act(async () => buttonNamed("Cancel open invites")?.click());
  expect(rpc.spaces.invites.cancel).toHaveBeenCalledWith({ spaceId: otherSpace.id });

  // Each Space waits for its own request.
  await reopen();
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(true);
  await act(async () => sending.resolve(invitation));
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(false);
});

it("holds nothing for another user who signs in while an email invitation is being sent", async () => {
  userId = "user-owner";
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
  await sendEmailInvitation();

  userId = "user-member";
  await reopen();
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(false);
});

it("keeps the hold in the QueryClient that started the request, so another client's screen is free", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
  await sendEmailInvitation();

  await reopen(space, new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  expect(buttonNamed("Cancel open invites")?.disabled).toBe(false);
});

it("removes a member only after confirming", async () => {
  await renderWith({ spaceName: "Home", members: [owner, member], canManage: true });
  rpc.spaces.members.remove.mockResolvedValue({ ok: true });
  rpc.spaces.members.list.mockResolvedValue({
    spaceName: "Home",
    members: [owner],
    canManage: true,
  });

  await act(async () => buttonNamed("Remove")?.click());
  expect(host.querySelector("h2")?.textContent).toBe("Remove Bob Stone?");
  expect(rpc.spaces.members.remove).not.toHaveBeenCalled();

  const confirm = [...host.querySelectorAll("button")].filter(
    (button) => button.textContent === "Remove",
  );
  await act(async () => confirm.at(-1)?.click());
  expect(rpc.spaces.members.remove).toHaveBeenCalledWith({
    spaceId: space.id,
    userId: member.userId,
  });
  await vi.waitFor(() =>
    expect(host.querySelectorAll('ul[aria-label="Members"] > li')).toHaveLength(1),
  );
  await vi.waitFor(() => expect(host.querySelector("h2")).toBeNull());
});

it("re-reads the people who can be added after removing a member", async () => {
  await renderWith({ spaceName: "Home", members: [owner, member], canManage: true, addable: [] });
  rpc.spaces.members.remove.mockResolvedValue({ ok: true });
  // Bob is still in the organization, so once removed he can be added directly again.
  rpc.spaces.members.list.mockResolvedValue({
    spaceName: "Home",
    members: [owner],
    canManage: true,
    addable: [member],
  });

  await act(async () => buttonNamed("Remove")?.click());
  const confirm = [...host.querySelectorAll("button")].filter(
    (button) => button.textContent === "Remove",
  );
  await act(async () => confirm.at(-1)?.click());

  await vi.waitFor(() => expect(rpc.spaces.members.list).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(buttonNamed("Bob Stone")).toBeDefined());
});

it("adds someone from the organization, and keeps the link for anyone else", async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const colleague = {
    userId: "user-colleague",
    name: "Cy Ray",
    email: "cy@example.test",
    image: null,
  };
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, addable: [colleague] });
  rpc.spaces.members.add.mockResolvedValue({ ok: true });
  rpc.spaces.members.list.mockResolvedValue({
    spaceName: "Home",
    members: [owner, { ...colleague, role: "member" }],
    canManage: true,
    addable: [],
  });

  await act(async () => buttonNamed("Cy Ray")?.click());
  expect(rpc.spaces.members.add).toHaveBeenCalledWith({
    spaceId: space.id,
    userId: "user-colleague",
  });
  await vi.waitFor(() =>
    expect(
      [...host.querySelectorAll('ul[aria-label="Members"] > li')].map((row) => row.textContent),
    ).toEqual(["AAda LovelaceOwnerada@example.test", "CCy Raycy@example.testRemove"]),
  );

  rpc.spaces.invites.create.mockResolvedValue({
    url: "https://rakazo.example/invite/token-2",
    expiresAt: new Date().toISOString(),
  });
  await act(async () => buttonNamed("Copy invite link")?.click());
  expect(writeText).toHaveBeenCalledWith("https://rakazo.example/invite/token-2");
});

it("never shows a Space's people once another Space is open, even after an add", async () => {
  const colleague = {
    userId: "user-colleague",
    name: "Cy Ray",
    email: "cy@example.test",
    image: null,
  };
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, addable: [colleague] });
  rpc.spaces.members.add.mockResolvedValue({ ok: true });
  await act(async () => buttonNamed("Cy Ray")?.click());
  await vi.waitFor(() => expect(rpc.spaces.members.list).toHaveBeenCalledTimes(2));

  const loading = deferred<SpaceMembers>();
  rpc.spaces.members.list.mockReturnValue(loading.promise);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SpaceMembersSettings space={{ id: "space-other", name: "Work" }} onLeft={vi.fn()} />
      </QueryClientProvider>,
    ),
  );
  expect(host.querySelector('ul[aria-label="Members"]')).toBeNull();
  expect(buttonNamed("Cy Ray")).toBeUndefined();
  await act(async () =>
    loading.resolve({ spaceName: "Work", members: [owner, member], canManage: true }),
  );
  await vi.waitFor(() =>
    expect(
      [...host.querySelectorAll('ul[aria-label="Members"] > li')].map((row) => row.textContent),
    ).toEqual(["AAda LovelaceOwnerada@example.test", "BBob Stonebob@example.testRemove"]),
  );
});

it("tags guests, and says before inviting someone by email that they are outside the organization", async () => {
  const colleague = {
    userId: "user-colleague",
    name: "Cy Ray",
    email: "cy@example.test",
    image: null,
  };
  const guest = { ...member, guest: true };
  await renderWith({
    spaceName: "Home",
    members: [owner, guest],
    canManage: true,
    addable: [colleague],
    organizationName: "Acme",
  });
  expect(
    [...host.querySelectorAll('ul[aria-label="Members"] > li')].map((row) => row.textContent),
  ).toEqual(["AAda LovelaceOwnerada@example.test", "BBob StoneExternalbob@example.testRemove"]);

  await act(async () => buttonNamed("Invite by email")?.click());
  const notice = "Not in Acme. They'll only see this Space.";
  await type("CY@example.test");
  expect(host.textContent).not.toContain(notice);
  await type("dee@example");
  expect(host.textContent).not.toContain(notice);
  expect(buttonNamed("Invite")?.disabled).toBe(true);
  await type("dee@example.test");
  expect(host.textContent).toContain(notice);

  rpc.spaces.invites.create.mockResolvedValue({
    url: "https://rakazo.example/invite/token-3",
    expiresAt: new Date().toISOString(),
    emailed: true,
  });
  await act(async () => buttonNamed("Invite")?.click());
  expect(rpc.spaces.invites.create).toHaveBeenCalledWith({
    spaceId: space.id,
    email: "dee@example.test",
  });
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("Invitation sent"));
  expect(host.querySelector('input[aria-label="Email"]')).toBeNull();

  // Someone already in the organization is added directly.
  rpc.spaces.members.add.mockResolvedValue({ ok: true });
  await act(async () => buttonNamed("Invite by email")?.click());
  await type("cy@example.test");
  await act(async () => buttonNamed("Invite")?.click());
  expect(rpc.spaces.members.add).toHaveBeenCalledWith({
    spaceId: space.id,
    userId: "user-colleague",
  });
  expect(rpc.spaces.invites.create).toHaveBeenCalledTimes(1);
});

it("drops a confirmation asked in one Space once another Space is open", async () => {
  await renderWith({ spaceName: "Home", members: [owner, member], canManage: true });
  await act(async () => buttonNamed("Remove")?.click());
  expect(host.querySelector("h2")?.textContent).toBe("Remove Bob Stone?");

  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SpaceMembersSettings space={{ id: "space-other", name: "Work" }} onLeft={vi.fn()} />
      </QueryClientProvider>,
    ),
  );
  expect(host.querySelector("h2")).toBeNull();
  expect(rpc.spaces.members.remove).not.toHaveBeenCalled();
});

it("never brings back a link whose copy finishes after the invites were cancelled", async () => {
  const copying = deferred<undefined>();
  const writeText = vi.fn(() => copying.promise);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
  rpc.spaces.invites.create.mockResolvedValue({
    url: "https://rakazo.example/invite/token-4",
    expiresAt: new Date().toISOString(),
  });
  rpc.spaces.invites.cancel.mockResolvedValue({ ok: true });

  await act(async () => buttonNamed("Copy invite link")?.click());
  await vi.waitFor(() => expect(writeText).toHaveBeenCalled());
  await act(async () => buttonNamed("Cancel open invites")?.click());
  await vi.waitFor(() => expect(rpc.spaces.invites.cancel).toHaveBeenCalled());
  await act(async () => copying.reject(new Error("denied")));

  expect(host.querySelector('input[aria-label="Invite link"]')).toBeNull();
});

it("shows the latest failure, not an older one", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, openInvites: 1 });
  rpc.spaces.invites.create.mockRejectedValueOnce(new Error("link failed"));
  await act(async () => buttonNamed("Copy invite link")?.click());
  await vi.waitFor(() => expect(host.textContent).toContain("link failed"));

  rpc.spaces.invites.cancel.mockRejectedValueOnce(new Error("cancel failed"));
  await act(async () => buttonNamed("Cancel open invites")?.click());
  await vi.waitFor(() => expect(host.textContent).toContain("cancel failed"));
  expect(host.textContent).not.toContain("link failed");
});

it("shows an action's failure over a failed re-read of the list", async () => {
  const colleague = {
    userId: "user-colleague",
    name: "Cy Ray",
    email: "cy@example.test",
    image: null,
  };
  await renderWith({ spaceName: "Home", members: [owner], canManage: true, addable: [colleague] });
  rpc.spaces.members.add.mockResolvedValue({ ok: true });
  rpc.spaces.members.list.mockRejectedValue(new Error("list failed"));
  await act(async () => buttonNamed("Cy Ray")?.click());
  await vi.waitFor(() => expect(host.textContent).toContain("list failed"));

  rpc.spaces.invites.create.mockRejectedValueOnce(new Error("link failed"));
  await act(async () => buttonNamed("Copy invite link")?.click());
  await vi.waitFor(() => expect(host.textContent).toContain("link failed"));
});

/** Holds one invite link and one email invitation, both still on their way. */
async function holdLinkAndEmailInvites() {
  const link = deferred<typeof invitation>();
  const email = deferred<typeof invitation>();
  rpc.spaces.invites.create.mockImplementation((ask: { spaceId: string; email?: string }) =>
    ask.email ? email.promise : link.promise,
  );
  // The order a person can actually click: while a link is being made the Invite menu is held,
  // so the email form opens first and the link starts while the email is still on its way.
  await act(async () => buttonNamed("Invite by email")?.click());
  await type("dee@example.test");
  await act(async () => buttonNamed("Invite")?.click());
  await act(async () => buttonNamed("Copy invite link")?.click());
  expect(rpc.spaces.invites.create).toHaveBeenCalledTimes(2);
  return { link, email };
}

it("shows the email invitation's failure when it lands after a failed invite link", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true });
  const { link, email } = await holdLinkAndEmailInvites();

  await act(async () => link.reject(new Error("link failed")));
  await vi.waitFor(() => expect(host.textContent).toContain("link failed"));

  // Both are still unresolved failures, so the one that landed last takes the line.
  await act(async () => email.reject(new Error("mailer down")));
  await vi.waitFor(() => expect(host.textContent).toContain("mailer down"));
  expect(host.textContent).not.toContain("link failed");
});

it("shows the invite link's failure when it lands after a failed email invitation", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true });
  const { link, email } = await holdLinkAndEmailInvites();

  await act(async () => email.reject(new Error("mailer down")));
  await vi.waitFor(() => expect(host.textContent).toContain("mailer down"));

  await act(async () => link.reject(new Error("link failed")));
  await vi.waitFor(() => expect(host.textContent).toContain("link failed"));
  expect(host.textContent).not.toContain("mailer down");
});

it("shows the invite link's failure when both rejections land in one tick", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true });
  const { link, email } = await holdLinkAndEmailInvites();

  // One tick delivers both failures, the email invitation's first, so the link failed last.
  await act(async () => {
    email.reject(new Error("mailer down"));
    link.reject(new Error("link failed"));
  });
  await vi.waitFor(() => expect(host.textContent).toContain("link failed"));
  expect(host.textContent).not.toContain("mailer down");
});

it("keeps the link's failure shown when a newer email invitation succeeds", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true });
  const { link, email } = await holdLinkAndEmailInvites();

  await act(async () => link.reject(new Error("link failed")));
  await vi.waitFor(() => expect(host.textContent).toContain("link failed"));

  await act(async () => email.resolve(invitation));
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("Invitation sent"));
  // The email went out, but the link is still unmade, so its failure stays on the line.
  expect(host.textContent).toContain("link failed");
});

it("keeps a failure with its Space, and shows that Space's latest one when it comes back", async () => {
  await renderWith({ spaceName: "Home", members: [owner], canManage: true });
  const { link, email } = await holdLinkAndEmailInvites();

  // Both of this Space's actions fail while it is the one on screen, the email invitation last.
  await act(async () => link.reject(new Error("link failed")));
  await vi.waitFor(() => expect(host.textContent).toContain("link failed"));
  await act(async () => email.reject(new Error("mailer down")));
  await vi.waitFor(() => expect(host.textContent).toContain("mailer down"));
  expect(host.textContent).not.toContain("link failed");

  await show(otherSpace);
  expect(host.textContent).not.toContain("mailer down");

  // This Space's own failure shows, never masked by the other Space's.
  rpc.spaces.invites.create.mockRejectedValueOnce(new Error("work failed"));
  await act(async () => buttonNamed("Copy invite link")?.click());
  await vi.waitFor(() => expect(host.textContent).toContain("work failed"));
  expect(host.textContent).not.toContain("link failed");
  expect(host.textContent).not.toContain("mailer down");

  // Back on the first Space, its own latest failure shows, not the older link one.
  await show(space);
  expect(host.textContent).toContain("mailer down");
  expect(host.textContent).not.toContain("link failed");
  expect(host.textContent).not.toContain("work failed");
});
