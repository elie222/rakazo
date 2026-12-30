import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { DatabaseSync } from "node:sqlite";

function powerShell(command, input, errorMessage) {
  const script = `$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$value = [Console]::In.ReadToEnd()
${command}`;
  return new Promise((resolve, reject) => {
    const child = execFile(
      "pwsh",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 10_000, windowsHide: true },
      (error, stdout) => (error ? reject(new Error(errorMessage)) : resolve(stdout)),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input, "utf8");
  });
}

export async function windowsDataDir() {
  const local = await powerShell(
    "[Console]::Out.Write([Environment]::GetFolderPath('LocalApplicationData'))",
    "",
    "Could not locate Windows local app data. Check that PowerShell 7 is on PATH.",
  );
  if (!local) throw new Error("Windows did not return a local app data directory.");
  return join(local, "Rakazo", "Muse");
}

export function windowsStorage(dataDir) {
  const configPath = join(dataDir, "muse-pairing.dpapi");
  return {
    dataDir,
    async exclusive(action) {
      mkdirSync(dataDir, { recursive: true });
      const lock = new DatabaseSync(join(dataDir, "muse-pairing-lock.sqlite"));
      try {
        try {
          lock.exec("BEGIN IMMEDIATE");
        } catch (error) {
          if (error.errcode === 5) throw new Error("Close the running Muse helper first.");
          throw error;
        }
        return await action();
      } finally {
        lock.close();
      }
    },
    async read() {
      let encrypted;
      try {
        encrypted = readFileSync(configPath, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      const json = await powerShell(
        "$secure = ConvertTo-SecureString -String $value\n[Console]::Out.Write((ConvertFrom-SecureString -SecureString $secure -AsPlainText))",
        encrypted,
        "Could not unlock Muse pairing for this Windows user.",
      );
      try {
        return JSON.parse(json);
      } catch {
        throw new Error("Could not read the Muse pairing.");
      }
    },
    async write(config) {
      const encrypted = await powerShell(
        "$secure = ConvertTo-SecureString -String $value -AsPlainText -Force\n[Console]::Out.Write((ConvertFrom-SecureString -SecureString $secure))",
        JSON.stringify(config),
        "Could not protect the Muse pairing for this Windows user.",
      );
      const temporary = join(dataDir, `${randomUUID()}.tmp`);
      try {
        writeFileSync(temporary, encrypted, { flag: "wx", flush: true });
        renameSync(temporary, configPath);
      } finally {
        rmSync(temporary, { force: true });
      }
    },
    copy(token) {
      return powerShell("Set-Clipboard -Value $value", token, "Could not copy the Muse token.");
    },
  };
}

export function openTerminal(input, output, onInterrupt) {
  if (!input.isTTY || !output.isTTY)
    throw new Error("Open the Muse helper in an interactive terminal.");
  const wasRaw = input.isRaw;
  emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  let pending;

  function keypress(value, key) {
    if (key.ctrl && key.name === "c") {
      onInterrupt();
      return;
    }
    if (!pending) return;
    if (key.name === "return" || key.name === "enter") {
      pending.finish();
    } else if (key.name === "escape") {
      pending.finish("cancel");
    } else if (key.name === "backspace") {
      if (pending.value.length && !pending.hidden) output.write("\b \b");
      pending.value = pending.value.slice(0, -1);
    } else if (
      value &&
      /^[\x20-\x7e]+$/.test(value) &&
      pending.value.length + value.length <= 4096
    ) {
      pending.value += value;
      if (!pending.hidden) output.write(value);
    }
  }

  input.on("keypress", keypress);
  input.on("end", onInterrupt);
  return {
    write(line) {
      output.write(`${line}\n`);
    },
    ask(question, { hidden = false, signal } = {}) {
      signal?.throwIfAborted();
      if (pending) throw new Error("A terminal prompt is already open.");
      output.write(`${question} `);
      return new Promise((resolve, reject) => {
        const abort = () => {
          finish();
          reject(signal.reason);
        };
        function finish() {
          pending = undefined;
          signal?.removeEventListener("abort", abort);
          output.write("\n");
        }
        pending = {
          hidden,
          value: "",
          finish(value = pending.value) {
            finish();
            resolve(value);
          },
        };
        signal?.addEventListener("abort", abort, { once: true });
      });
    },
    close() {
      input.off("keypress", keypress);
      input.off("end", onInterrupt);
      input.setRawMode(wasRaw);
      input.pause();
    },
  };
}
