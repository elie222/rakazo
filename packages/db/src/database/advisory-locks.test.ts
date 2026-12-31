import { describe, expect, it, vi } from "vitest";
import {
  advisoryLock,
  advisoryLockSql,
  artifactVersionLock,
  computerQuotaLock,
  connectionProviderLock,
  credentialProviderLock,
  homeCacheLockKey,
  messagingLinkHoldLock,
  primaryBotLock,
  spaceContentLock,
  tryAdvisoryLock,
  tryAdvisoryLockSql,
} from "./advisory-locks.js";
import type { Prisma } from "./client.js";

describe("advisoryLock", () => {
  it("preserves the shipped hash expression, namespace, separator and seed for each lock form", () => {
    const primary = advisoryLockSql(primaryBotLock("u1"));
    expect(primary.text).toBe(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text AS "lock"',
    );
    expect(primary.values).toEqual(["primary:u1"]);

    const spaceShared = advisoryLockSql(spaceContentLock("s1"), { mode: "shared" });
    expect(spaceShared.text).toBe(
      'SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))::text AS "lock"',
    );
    expect(spaceShared.values).toEqual(["s1"]);

    const quota = advisoryLockSql(computerQuotaLock("u1"));
    expect(quota.text).toBe(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 1))::text AS "lock"',
    );
    expect(quota.values).toEqual(["u1"]);

    const cred = advisoryLockSql(credentialProviderLock("oauth:", "u1"));
    expect(cred.text).toBe('SELECT pg_advisory_xact_lock(hashtext($1))::text AS "lock"');
    expect(cred.values).toEqual(["oauth:u1"]);

    const hold = advisoryLockSql(messagingLinkHoldLock("telegram", "123"));
    expect(hold.values).toEqual([JSON.stringify(["messaging-link-hold", "telegram", "123"])]);

    const artifact = advisoryLockSql(artifactVersionLock("s1\u001fb1\u001f\u001f", "Report.PDF"));
    expect(artifact.text).toBe(
      'SELECT pg_advisory_xact_lock(hashtextextended($1 || lower($2), 0))::text AS "lock"',
    );
    expect(artifact.values).toEqual(["s1\u001fb1\u001f\u001f", "Report.PDF"]);

    const cache = tryAdvisoryLockSql(homeCacheLockKey("home-1"));
    expect(cache.text).toBe(
      "SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) AS acquired",
    );
    expect(cache.values).toEqual(["home-cache", "home-1"]);
  });

  it("dispatches tagged templates through $executeRaw for pair locks and $queryRaw for other locks", async () => {
    const tx = {
      $executeRaw: vi.fn(async (_strings: TemplateStringsArray, ..._values: unknown[]) => 0),
      $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ..._values: unknown[]) => [
        { acquired: true },
      ]),
    };
    const client = tx as unknown as Prisma.TransactionClient;

    await advisoryLock(client, connectionProviderLock("scope-1"));
    expect(tx.$executeRaw).toHaveBeenCalledOnce();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.$executeRaw.mock.calls[0]?.[0].join("?")).toBe(
      "SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))",
    );
    expect(tx.$executeRaw.mock.calls[0]?.slice(1)).toEqual(["connection-provider", "scope-1"]);

    await advisoryLock(client, primaryBotLock("u1"));
    await advisoryLock(client, spaceContentLock("s1"), { mode: "shared" });
    await advisoryLock(client, computerQuotaLock("u1"));
    await advisoryLock(client, credentialProviderLock("oauth:", "u1"));
    await advisoryLock(client, artifactVersionLock("p:", "Report.PDF"));
    await expect(tryAdvisoryLock(client, connectionProviderLock("scope-1"))).resolves.toBe(true);

    expect(
      tx.$queryRaw.mock.calls.map(([strings, ...values]) => [strings.join("?"), ...values]),
    ).toEqual([
      ['SELECT pg_advisory_xact_lock(hashtextextended(?, 0))::text AS "lock"', "primary:u1"],
      ['SELECT pg_advisory_xact_lock_shared(hashtextextended(?, 0))::text AS "lock"', "s1"],
      ['SELECT pg_advisory_xact_lock(hashtextextended(?, 1))::text AS "lock"', "u1"],
      ['SELECT pg_advisory_xact_lock(hashtext(?))::text AS "lock"', "oauth:u1"],
      [
        'SELECT pg_advisory_xact_lock(hashtextextended(? || lower(?), 0))::text AS "lock"',
        "p:",
        "Report.PDF",
      ],
      [
        "SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?)) AS acquired",
        "connection-provider",
        "scope-1",
      ],
    ]);
  });
});
