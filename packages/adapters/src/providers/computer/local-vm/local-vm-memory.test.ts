import { expect, it } from "vitest";
import { vmMemoryBytes } from "./local-vm-memory.js";

const MIB = 1024 ** 2;

it.each<[string, number | undefined]>([
  ["2g", 2048 * MIB],
  [" 2 GiB ", 2048 * MIB],
  ["1.5gb", 1536 * MIB],
  ["512m", 512 * MIB],
  ["2048k", 2 * MIB],
  ["1048576", MIB],
  ["1.9m", MIB],
  ["1024", 0],
  ["", undefined],
  ["g", undefined],
  ["2x", undefined],
  ["-1g", undefined],
])("reads %j as Apple's container does", (value, bytes) => {
  expect(vmMemoryBytes(value)).toBe(bytes);
});
