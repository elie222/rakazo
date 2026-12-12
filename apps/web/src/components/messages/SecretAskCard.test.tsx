// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
import { toast } from "@rakazo/ui-web";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@rakazo/chat-ui/web", () => ({
  ChatMarkdown: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  useLinkFavicon: () => ({ icon: null, unusable: () => undefined }),
}));
vi.mock("../../lib/query/rpc", () => ({
  rpc: {},
  rpcForSpace: () => ({}),
  createSpaceRpc: () => ({}),
  selectedSpaceId: () => null,
}));
// A card's editor lists the vault's saved contacts; these cards need none.
vi.mock("../vault/use-vault-contacts", () => ({ useVaultContacts: () => [] }));

import type { AskBlock } from "./AskCard";
import { SecretAskCard } from "./SecretAskCard";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const secretCard: AskBlock = {
  kind: "ask",
  text: "API key",
  input: "secret",
  purpose: "api_key",
  credential: { name: "example_api", origin: "https://api.example.test", auth: { type: "bearer" } },
  status: "pending",
};

async function render(
  onAnswer: () => Promise<void>,
  onDismiss: () => Promise<void> = async () => undefined,
  block = secretCard,
) {
  await act(async () =>
    root.render(
      <SecretAskCard
        block={block}
        canAnswer
        canDismiss
        onAnswer={onAnswer}
        onDismiss={onDismiss}
      />,
    ),
  );
}

function button(name: string) {
  return [...container.querySelectorAll("button")].find((item) => item.textContent === name);
}

function alert() {
  return container.querySelector('[role="alert"]');
}

async function type(value: string) {
  await act(async () => {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("keeps the command variable out of the credential request", async () => {
  await render(async () => undefined, undefined, {
    ...secretCard,
    text: "Repository access token",
    credential: { name: "repo-token", origin: "", auth: { type: "command" } },
  });
  expect(container.textContent).not.toContain("REPO_TOKEN");
  expect(container.querySelector('[data-testid="secret-ask-destination"]')).toBeNull();
});

it("announces a failed inline answer and clears the typed value", async () => {
  await render(async () => {
    throw new Error("server detail");
  });
  expect(alert()?.textContent).toBe("");

  await type("example-key");
  await act(async () => button("Save")!.click());

  expect(alert()?.textContent).toBe("Could not submit this answer");
  expect(container.textContent).not.toContain("server detail");
  expect(container.querySelector<HTMLInputElement>('input[aria-label="API key"]')!.value).toBe("");
});

it("announces a failed dismissal", async () => {
  await render(
    async () => undefined,
    async () => {
      throw new Error("server detail");
    },
  );

  expect(alert()?.textContent).toBe("");
  await act(async () => button("Dismiss")!.click());

  expect(alert()?.textContent).toBe("Could not submit this answer");
  expect(container.textContent).not.toContain("server detail");
});

it("announces a second failure in a row", async () => {
  const onAnswer = vi.fn(async () => {
    throw new Error("offline");
  });
  await render(onAnswer);

  await type("first-key");
  await act(async () => button("Save")!.click());
  expect(alert()?.textContent).toBe("Could not submit this answer");

  await type("second-key");
  await act(async () => button("Save")!.click());

  expect(onAnswer).toHaveBeenCalledTimes(2);
  expect(alert()?.textContent).toBe("Could not submit this answer");
});

const codeCard: AskBlock = {
  kind: "ask",
  text: "Code for login.finch.example.test",
  input: "secret",
  purpose: "otp",
  oneTimeCode: { origin: "https://login.finch.example.test" },
  status: "pending",
};

it("offers a held texted code to the person, who uses it or turns it down", async () => {
  const onCodeOffer = vi.fn(async () => undefined);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SecretAskCard
          block={{
            ...codeCard,
            codeOffer: {
              sender: "FinchBank",
              site: "example.test",
              receivedAt: "2026-12-01T10:00:00.000Z",
            },
          }}
          canAnswer
          canDismiss
          onAnswer={async () => undefined}
          onDismiss={async () => undefined}
          onCodeOffer={onCodeOffer}
        />
      </QueryClientProvider>,
    ),
  );
  expect(container.textContent).toContain("Use texts from FinchBank for example.test?");
  // The code itself is never on the card.
  await act(async () => button("Not now")!.click());
  expect(onCodeOffer).toHaveBeenCalledWith(false);
  await act(async () => button("Use")!.click());
  expect(onCodeOffer).toHaveBeenLastCalledWith(true);
});

it("says why a Use tap failed after the offer has left the card", async () => {
  const error = vi.spyOn(toast, "error");
  const refused = deferred();
  const offered = {
    sender: "FinchBank",
    site: "example.test",
    receivedAt: "2026-12-01T10:00:00.000Z",
  };
  const show = (codeOffer?: typeof offered) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <SecretAskCard
            block={{ ...codeCard, ...(codeOffer ? { codeOffer } : {}) }}
            canAnswer
            canDismiss
            onAnswer={async () => undefined}
            onDismiss={async () => undefined}
            onCodeOffer={() => refused.promise}
          />
        </QueryClientProvider>,
      ),
    );
  await show(offered);
  await act(async () => button("Use")!.click());
  // The server drops the offer, and the card's update arrives before the refusal.
  await show();
  expect(container.textContent).not.toContain("Use texts from");
  await act(async () => refused.reject(new Error("This code was not for this card")));
  expect(error).toHaveBeenCalledTimes(1);
});

it("says where an answered code came from", async () => {
  await render(async () => undefined, undefined, {
    ...codeCard,
    status: "answered",
    filledFrom: { source: "text" },
  });
  expect(container.textContent).toContain("Filled from a text");
});
