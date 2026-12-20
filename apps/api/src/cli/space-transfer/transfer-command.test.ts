import { expect, it } from "vitest";
import { parseCommand } from "./transfer-command.js";

it("rejects preview flags on a confirmed source deletion", () => {
  const args = ["delete-source", "space", "--receipt", "receipt", "--confirm"];
  expect(parseCommand(args)).toMatchObject({ command: "delete-source", confirm: true });
  expect(parseCommand([...args, "--dry-run"])).toBeUndefined();
  expect(parseCommand([...args, "--rehearsal"])).toBeUndefined();
});
