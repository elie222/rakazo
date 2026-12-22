import { describe, expect, it, vi } from "vitest";
import { EmailEmulator } from "./email-emulator.js";

describe("EmailEmulator", () => {
  it("keeps the original recipients and headers when a message is reused", async () => {
    const emulator = new EmailEmulator();
    const message = {
      to: ["first@example.test"],
      cc: ["copy@example.test"],
      headers: { "X-Sequence": "1" },
      subject: "Update",
      text: "Ready",
    };

    await emulator.send(message);
    message.to[0] = "second@example.test";
    message.cc.length = 0;
    message.headers["X-Sequence"] = "2";

    expect(emulator.sent[0]).toMatchObject({
      to: ["first@example.test"],
      cc: ["copy@example.test"],
      headers: { "X-Sequence": "1" },
    });
  });

  it("captures independent copies of outbound email", async () => {
    const onSend = vi.fn();
    const emulator = new EmailEmulator(onSend);
    const message = {
      to: "ada@example.test",
      subject: "Reset password",
      text: "Use this link",
    };

    await emulator.send(message);
    message.text = "changed after delivery";

    expect(emulator.sent).toEqual([
      { to: "ada@example.test", subject: "Reset password", text: "Use this link" },
    ]);
    expect(onSend).toHaveBeenCalledWith(emulator.sent[0]);
  });

  it("can emulate a bounded delivery failure", async () => {
    const emulator = new EmailEmulator();
    emulator.failNextSends(1);

    await expect(
      emulator.send({ to: "ada@example.test", subject: "First", text: "fail" }),
    ).rejects.toThrow("Emulated email delivery failure");
    await expect(
      emulator.send({ to: "ada@example.test", subject: "Second", text: "works" }),
    ).resolves.toBeUndefined();
  });
});
