import assert from "node:assert/strict";

export interface AccessDriver {
  click(button: string, match: () => boolean): Promise<void>;
  has(label: string): boolean;
  shown(text: string): boolean;
  shot(name: string): Promise<void>;
  send(action: Record<string, unknown>): void;
  wait(label: string, match: () => boolean): Promise<void>;
}

export async function verifyRegistration({ click, has, shown, shot, send, wait }: AccessDriver) {
  await click("Create account", () => has("Back to sign in"));
  await shot("create-account");
  for (const [field, text] of Object.entries({
    name: "Reader",
    email: "reader@example.test",
    password: "local-example-only",
  })) {
    send({ field: `account-${field}`, text });
    await wait("registration form", () => has("Create account"));
  }
  await click("Create account", () => shown("Create your first bot") && !has("Scout"));
  await shot("new-account");
}

export async function verifyServer(
  { click, has, shown, shot, send, wait }: AccessDriver,
  local: string,
  headers: Record<string, string>,
  connected: () => boolean,
) {
  await wait("server picker", () => has("Connect") && has("Rakazo Cloud"));
  await shot("choose-server");
  const origin = new URL(local).origin;
  send({ field: "origin", text: origin });
  await wait("server address", () => has("Connect"));
  await click("Connect", () => has("Sign in") && shown(origin));
  await shot("server-sign-in");
  for (const [field, text] of Object.entries({
    email: "demo@example.test",
    password: "demo-password-1234",
  })) {
    send({ field: `account-${field}`, text });
    await wait("credentials", () => has("Sign in"));
  }
  await click("Sign in", () => has("Writer"));
  await click("Writer", connected);
  await shot("server-chats");
  const phone = await pairFixture(origin, headers);
  assert.equal(await phone(), 200);
  await click("Account menu", () => has("Settings"));
  await click("Settings", () => has("Computers"));
  await click("Computers", () => shown("Trail phone") && has("Sign out phone"));
  await shot("paired-phones");
  await click("Sign out phone", () => has("Confirm sign out"));
  await shot("confirm-phone");
  await click("Confirm sign out", () => shown("No paired phones"));
  assert.equal(await phone(), 401);
  await shot("revoked-phone");
  await click("Close settings", () => !has("Close settings"));
  await click("Account menu", () => has("Sign out"));
  await click("Sign out", () => has("Change server") && !has("Scout"));
  await click("Change server", () => has("Connect") && !has("Sign in"));
}

async function pairFixture(origin: string, headers: Record<string, string>) {
  const url = `${origin}/api/auth/phone-pairing/`;
  const common = { "content-type": "application/json", origin: "rakazo://" };
  const create = await fetch(`${url}create`, {
    method: "POST",
    headers: { ...common, ...headers },
    body: "{}",
  });
  assert.equal(create.status, 200);
  const { code } = (await create.json()) as { code: string };
  const exchange = await fetch(`${url}exchange`, {
    method: "POST",
    headers: common,
    body: JSON.stringify({ code, deviceName: "Trail phone" }),
  });
  assert.equal(exchange.status, 200);
  const token = exchange.headers.get("set-auth-token");
  assert(token);
  return async () => {
    const response = await fetch(`${origin}/rpc/me`, {
      method: "POST",
      headers: { ...common, authorization: `Bearer ${token}` },
      body: '{"json":{}}',
    });
    await response.body?.cancel();
    return response.status;
  };
}
