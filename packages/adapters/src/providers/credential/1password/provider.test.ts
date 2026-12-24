import { AutofillBehavior, ItemCategory, ItemFieldType, ItemState } from "@1password/sdk";
import { describe, expect, it, vi } from "vitest";
import { onePasswordProvider } from "./provider.js";

const origin = "https://example.test";
// Include both characters that differ between standard and URL-safe base64.
const paddedToken = (signInAddress: string, pad = "") =>
  "ops_" + Buffer.from(JSON.stringify({ a: `>>>???${pad}`, signInAddress })).toString("base64");
const token = (signInAddress: string) => paddedToken(signInAddress).replace(/=+$/, "");
const access = { vaultId: "shared", token: token("sample.ent.1password.com") };
const signal = new AbortController().signal;
const request = { itemId: "login", origin, kind: "fill" as const };
const site = {
  label: "website",
  url: `${origin}/login?private=omit`,
  autofillBehavior: AutofillBehavior.ExactDomain,
};

function setup() {
  const overview = {
    id: request.itemId,
    vaultId: access.vaultId,
    title: "Example",
    category: ItemCategory.Login,
    state: ItemState.Active,
    updatedAt: new Date(1000),
    websites: [
      site,
      { ...site, url: "http://insecure.example" },
      { ...site, url: "https:malformed.example" },
      { ...site, url: "https://private.example", autofillBehavior: AutofillBehavior.Never },
    ],
  };
  const item = {
    ...overview,
    fields: [
      {
        id: "password",
        title: "Secret",
        sectionId: "custom",
        fieldType: ItemFieldType.Concealed,
        value: "private",
      },
      { id: "username", title: "Name", fieldType: ItemFieldType.Text, value: "test-user" },
      {
        id: "password",
        title: "Password",
        fieldType: ItemFieldType.Concealed,
        value: "test-password",
      },
      {
        id: "otp",
        title: "OTP",
        fieldType: ItemFieldType.Totp,
        value: "otpauth://totp/test?secret=JBSWY3DPEHPK3PXP&period=60",
      },
    ],
  };
  const vaults = [{ id: access.vaultId, title: "Shared" }];
  const items = {
    list: async () => [
      overview,
      { ...overview, id: "note", category: ItemCategory.SecureNote },
      { ...overview, id: "other", vaultId: "other" },
      { ...overview, id: "old", state: ItemState.Archived },
    ],
    getAll: vi.fn(async (_vaultId: string, ids: string[]) => ({
      individualResponses: ids.map((id) => ({ content: { ...item, id } })),
    })),
    get: vi.fn(async () => item),
  };
  const provider = onePasswordProvider(async () => ({
    vaults: { list: async () => vaults },
    items,
  }));
  return { provider, vaults, overview, item, items };
}

describe("1Password shared vault", () => {
  it("requires exactly one visible vault", async () => {
    const { provider, vaults } = setup();
    expect(await provider.connect(access.token)).toEqual(vaults[0]);
    vaults.push({ id: "extra", title: "Extra" });
    await expect(provider.connect(access.token)).rejects.toMatchObject({ reason: "refused" });
    vaults.length = 0;
    await expect(provider.connect(access.token)).rejects.toMatchObject({ reason: "refused" });
  });

  it("allows only trusted SDK destinations before opening the client", async () => {
    const { provider } = setup();
    for (const host of ["1password.ca", "https://my.1password.eu/", "my.1password.com"])
      await expect(provider.connect(token(host))).resolves.toMatchObject({ id: "shared" });
    // Standard Base64 tokens may carry single or double '=' padding depending on JSON length.
    const singlePad = paddedToken("my.1password.com", "x");
    const doublePad = paddedToken("my.1password.com");
    expect(singlePad.endsWith("=") && !singlePad.endsWith("==")).toBe(true);
    expect(doublePad.endsWith("==")).toBe(true);
    await expect(provider.connect(singlePad)).resolves.toMatchObject({ id: "shared" });
    await expect(provider.connect(doublePad)).resolves.toMatchObject({ id: "shared" });
    await expect(provider.connect(`${singlePad}=`)).rejects.toMatchObject({ reason: "invalid" });
    for (const host of [
      "my.1password.com.example.test",
      "https://user@my.1password.com",
      "http://my.1password.com",
      "my.1password.com:8443",
      "my.1password.com/path",
    ])
      await expect(provider.connect(token(host))).rejects.toMatchObject({ reason: "invalid" });
  });

  it("mirrors only safe metadata and refreshes the field list when a login changes", async () => {
    const { provider, items, item, overview } = setup();
    const first = await provider.catalog(access, [], signal);
    expect(first).toEqual([
      {
        id: "login",
        title: "Example",
        revision: 1000,
        urls: [origin],
        fields: [
          { label: "username", hidden: false },
          { label: "password", hidden: true },
        ],
        code: true,
      },
    ]);
    expect(await provider.catalog(access, first, signal)).toEqual(first);
    expect(items.getAll).toHaveBeenCalledTimes(1);
    overview.updatedAt = item.updatedAt = new Date(2000);
    item.fields.pop();
    const updated = await provider.catalog(access, first, signal);
    expect(updated[0]?.code).toBeUndefined();
    items.getAll.mockRejectedValueOnce(new Error(access.token));
    await expect(provider.catalog(access, first, signal)).rejects.toThrow(
      /^Credential provider unavailable$/,
    );
  });

  it("reads only built-in fields and returns a short-lived code without its key", async () => {
    const { provider } = setup();
    expect(await provider.read(access, request, signal)).toEqual({
      fields: [
        { label: "username", hidden: false, value: "test-user" },
        { label: "password", hidden: true, value: "test-password" },
      ],
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(10000);
      expect(await provider.read(access, { ...request, kind: "code" }, signal)).toEqual({
        code: expect.stringMatching(/^\d{6}$/),
        validUntil: 60000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses archived items, different sites and a site removed during the read", async () => {
    const { provider, item, overview, items } = setup();
    for (const other of [
      "https://sub.example.test",
      "https://private.example",
      "https://example.test:444",
    ]) {
      await expect(
        provider.read(access, { ...request, origin: other }, signal),
      ).rejects.toMatchObject({ reason: "refused" });
    }
    overview.state = ItemState.Archived;
    await expect(provider.read(access, request, signal)).rejects.toMatchObject({
      reason: "refused",
    });
    expect(items.get).not.toHaveBeenCalled();
    overview.state = ItemState.Active;
    item.websites = [{ ...site, autofillBehavior: AutofillBehavior.Never }];
    await expect(provider.read(access, request, signal)).rejects.toMatchObject({
      reason: "refused",
    });
    await expect(provider.read(access, { ...request, kind: "code" }, signal)).rejects.toMatchObject(
      { reason: "refused" },
    );
  });
});
