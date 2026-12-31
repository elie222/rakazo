import {
  legacyRoutineFromSubscriptions,
  patchLegacySubscriptions,
  subscriptionsFromLegacyRoutine,
} from "@rakazo/contracts";
import * as fc from "fast-check";
import { expect, it } from "vitest";
import { routinesMatchingSubscription } from "./inbound-routine.js";

it("preserves inbound behavior and opaque subscriptions through older clients' edits", () => {
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom("owner" as const, "domain" as const, null),
      fc.constantFrom("chat", "other", null),
      fc.array(fc.constantFrom("deploy", "order", "paid"), { minLength: 1, maxLength: 3 }),
      fc.array(fc.constantFrom("chat", "other", null), { minLength: 1, maxLength: 12 }),
      fc.constantFrom("Deploy", "unpaid", "other", "ORDER"),
      (webhookEnabled, githubEnabled, emailSenders, messageProvider, contains, providers, text) => {
        const filter = { contains };
        const legacy = {
          webhookEnabled,
          githubEnabled,
          emailSenders,
          messageProvider,
          eventFilters: {
            ...(webhookEnabled ? { webhook: filter } : {}),
            ...(githubEnabled ? { git: filter } : {}),
            ...(emailSenders ? { email: filter } : {}),
            ...(messageProvider ? { chat: filter } : {}),
            watch: filter,
          },
        };
        const opaque = [
          { kind: "event" as const, topic: "build", contains },
          {
            kind: "app" as const,
            provider: "example",
            app: "calendar",
            event: "created",
            accountId: "test",
            config: { folder: text },
          },
        ];
        let subscriptions = [...subscriptionsFromLegacyRoutine(legacy), ...opaque];
        expect(legacyRoutineFromSubscriptions(subscriptions, filter)).toEqual(legacy);
        let kept = !!messageProvider;
        let provider = messageProvider;
        for (const next of providers) {
          kept = kept && provider === next;
          provider = next;
          subscriptions = patchLegacySubscriptions(subscriptions, { messageProvider: next })!;
          expect(subscriptions.slice(-2)).toEqual(opaque);
          const matches = contains.some((word) => text.toLowerCase().includes(word));
          for (const [kind, enabled] of [
            ["webhook", webhookEnabled],
            ["git", githubEnabled],
            ["email", !!emailSenders],
            ["chat", !!provider],
          ] as const) {
            const expected = enabled && (matches || (kind === "chat" && !kept));
            expect(routinesMatchingSubscription([{ subscriptions }], kind, { text }).length).toBe(
              expected ? 1 : 0,
            );
          }
        }
      },
    ),
    { seed: 4701, numRuns: 150 },
  );
});
