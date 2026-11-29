import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "@rakazo/api/app";
import type { AppBootstrap, Bot, SpaceNavigation } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { sessionCookieHeader } from "../index.js";
import { startModelEmulator } from "../model-emulator.js";
import { asSystem } from "../system-db.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const origin = "http://127.0.0.1:5173";

it.skipIf(!databaseUrl)(
  "versions a bot's settings apart from its chat's time on every read",
  async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "rakazo-bot-settings-version-"));
    const fixtureKey = "offline-bot-settings-version-key";
    const model = await startModelEmulator({ apiKey: fixtureKey, steps: [] });
    const handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      webOrigin: origin,
      authUrl: origin,
    });
    try {
      const signup = await handles.app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          email: `bot-settings-version-${Date.now()}@example.test`,
          password: "test-password-123",
          name: "Settings tester",
        }),
      });
      expect(signup.status).toBeLessThan(400);
      const cookie = sessionCookieHeader(signup);
      const call = async <T>(procedure: string, json: unknown = {}): Promise<T> => {
        const response = await handles.app.request(`/rpc/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie, origin },
          body: JSON.stringify({ json }),
        });
        expect(response.status, procedure).toBe(200);
        return ((await response.json()) as { json: T }).json;
      };
      const db = asSystem(handles.prisma);
      const createdAt = (day: number) => new Date(Date.UTC(2026, 0, day, 0, 0, 0)).toISOString();
      const addMessage = (threadId: string, seq: number, day: number, text: string) =>
        db.message.create({
          data: {
            threadId,
            seq,
            role: "user",
            blocks: [{ kind: "text", text }],
            createdAt: new Date(createdAt(day)),
          },
        });

      const created = await call<Bot>("bots/create", {
        name: "Chatted",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
      await addMessage(created.threadId, 0, 1, "Question");
      // Last written just after that message, as a bot untouched since would be.
      await db.bot.update({
        where: { id: created.id },
        data: { updatedAt: new Date(createdAt(2)) },
      });

      const before = (await call<Bot[]>("bots/list")).find((bot) => bot.id === created.id);
      expect(before).toMatchObject({ updatedAt: createdAt(1), settingsUpdatedAt: createdAt(2) });

      // Saved from another window: settings the panel resends with each of its own saves.
      await call("models/connect", {
        provider: model.model.provider,
        modelId: model.model.id,
        baseUrl: model.baseUrl,
        apiKey: fixtureKey,
        contextWindow: 160_000,
        maxTokens: 4096,
      });
      const saved = await call<Bot>("bots/update", {
        botId: created.id,
        notifyOnFinish: false,
        autoSpeak: true,
        voiceId: "voice-2",
        modelProvider: model.model.provider,
        modelId: model.model.id,
      });
      const switched = await call<Bot>("bots/setComputer", {
        botId: created.id,
        mode: "dedicated",
      });
      // Each answer is newer than the copy a panel opened on.
      for (const answer of [saved, switched]) {
        expect(Date.parse(answer.settingsUpdatedAt ?? "")).toBeGreaterThan(
          Date.parse(before?.settingsUpdatedAt ?? ""),
        );
      }

      const navigation = await call<SpaceNavigation>("spaces/list");
      const bootstrap = await call<AppBootstrap>("bootstrap", { botId: created.id });
      const opened = await call<Bot>("bots/get", { botId: created.id });
      const relisted = (await call<Bot[]>("bots/list")).find((bot) => bot.id === created.id);
      for (const entry of [
        navigation.current.bots.find((bot) => bot.id === created.id),
        bootstrap.bots.find((bot) => bot.id === created.id),
        opened,
        relisted,
      ]) {
        expect(entry).toMatchObject({
          notifyOnFinish: false,
          autoSpeak: true,
          voiceId: "voice-2",
          modelProvider: model.model.provider,
          modelId: model.model.id,
          computerMode: "dedicated",
          // The saves did not move the chat's time.
          updatedAt: createdAt(1),
        });
        // No read is older than a save's answer, or a panel holding that answer would ignore it.
        expect(Date.parse(entry?.settingsUpdatedAt ?? "")).toBeGreaterThanOrEqual(
          Date.parse(switched.settingsUpdatedAt ?? ""),
        );
        expect(entry?.settingsUpdatedAt).toBe(relisted?.settingsUpdatedAt);
      }

      // A later message moves the chat's time and leaves the settings version where it is.
      await addMessage(created.threadId, 1, 3, "Answer");
      const later = (await call<Bot[]>("bots/list")).find((bot) => bot.id === created.id);
      expect(later).toMatchObject({
        updatedAt: createdAt(3),
        settingsUpdatedAt: relisted?.settingsUpdatedAt,
      });
    } finally {
      await handles.stop();
      await model.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  },
  120_000,
);
