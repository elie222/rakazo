import { expect, it } from "vitest";
import { withDiskReserve } from "./host-command.js";

const options = { cwd: "/", timeoutMs: 1000 };
const success = { ok: true, exitCode: 0, stdout: "", output: "" };

it("blocks downloads and builds on a low disk but leaves cached rollback available", async () => {
  const calls: string[][] = [];
  const run = withDiskReserve(
    async (_, args) => {
      calls.push(args);
      return success;
    },
    async () => 10 * 1024 ** 3 - 1,
  );
  for (const args of [
    ["pull", "baseline"],
    ["compose", "-p", "example", "--file", "compose.yml", "pull", "api"],
    ["compose", "up", "--build"],
  ]) {
    expect((await run("docker", args, options)).ok).toBe(false);
  }
  const rollback = ["compose", "-p", "pull", "up", "--pull", "never", "--no-build"];
  expect((await run("docker", rollback, options)).ok).toBe(true);
  expect(calls).toEqual([rollback]);
});

it("fails the pull step if unpacking used the database reserve", async () => {
  let available = 10 * 1024 ** 3;
  const run = withDiskReserve(
    async () => {
      available = 3 * 1024 ** 3 - 1;
      return success;
    },
    async () => available,
  );
  const result = await run(
    "docker",
    ["compose", "-p", "example", "--file", "compose.yml", "pull", "api"],
    options,
  );
  expect(result.ok).toBe(false);
  expect(result.output).toContain("3 GiB");
});

it("refuses a download when Docker storage cannot be measured", async () => {
  const run = withDiskReserve(
    async () => success,
    async () => {
      throw new Error("statfs failed");
    },
  );
  expect((await run("docker", ["pull", "app"], options)).ok).toBe(false);
});
