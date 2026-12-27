interface AccessDriver {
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
  await click("Account menu", () => has("Sign out"));
  await click("Sign out", () => has("Change server") && !has("Scout"));
  await click("Change server", () => has("Connect") && !has("Sign in"));
}
