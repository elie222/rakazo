import { expect, it } from "vitest";
import { replaceWidget } from "./widget-installation";

function fixture() {
  const events: string[] = [];
  const input = {
    pageId: "plan",
    spaceId: "team",
    base: "https://example.test",
    binding: "snapshot",
    store: {
      pageWidgetId: () => "original",
      updatePageWidget: async (): Promise<string | null> => null,
      preparePageWidget: async (json: string) => json,
      savePageWidget: (_id: string, json: string | null) =>
        events.push(`save ${JSON.parse(json!).appId}`),
    },
    current: () => true,
    install: async () => ({ appId: "replacement", token: "test" }),
    revoke: async (id: string) => events.push(`revoke ${id}`),
  };
  return { events, input };
}

it("updates an existing widget without needing another installation slot", async () => {
  const { input, events } = fixture();
  input.install = async () => {
    throw new Error("At limit");
  };
  input.store.updatePageWidget = async () => JSON.stringify({ appId: "original" });
  expect(await replaceWidget(input)).toBe(true);
  expect(events).toEqual(["save original"]);
});

it("retires the old widget only after its replacement is saved", async () => {
  const { input, events } = fixture();
  await replaceWidget(input);
  expect(events).toEqual(["save replacement", "revoke original"]);
});

it("leaves a working widget alone if the first reading fails", async () => {
  const { input, events } = fixture();
  input.store.preparePageWidget = async () => {
    throw new Error("offline");
  };
  await expect(replaceWidget(input)).rejects.toThrow("offline");
  expect(events).toEqual(["revoke replacement"]);
});

it("cannot restore a widget after sign-out during the initial reading", async () => {
  const { input, events } = fixture();
  let signedIn = true;
  input.current = () => signedIn;
  input.store.preparePageWidget = async (json) => {
    signedIn = false;
    return json;
  };
  expect(await replaceWidget(input)).toBe(false);
  expect(events).toEqual(["revoke replacement"]);
});
