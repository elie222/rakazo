import { describe, expect, it } from "vitest";
import type { ReusableArtifactEntry } from "./artifact-dedupe.js";
import {
  computeArtifactDigest,
  findReusableArtifact,
  matchArtifactsByName,
} from "./artifact-dedupe.js";

const payload = new TextEncoder().encode("quarterly report contents");
const digest = computeArtifactDigest(payload);

const ownEntry: ReusableArtifactEntry = {
  id: "art-own",
  spaceId: "space-1",
  ownerUserId: "user-1",
  sharedInSpace: false,
  name: "Q4-Report.pdf",
  mimeType: "application/pdf",
  sizeBytes: payload.byteLength,
  sha256: digest,
};

const sharedEntry: ReusableArtifactEntry = {
  id: "art-shared",
  spaceId: "space-1",
  ownerUserId: "user-2",
  sharedInSpace: true,
  name: "Team-Report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 42,
  sha256: "a".repeat(64),
};

const privateOtherUser: ReusableArtifactEntry = {
  id: "art-private",
  spaceId: "space-1",
  ownerUserId: "user-2",
  sharedInSpace: false,
  name: "Secret-Report.pdf",
  mimeType: "application/pdf",
  sizeBytes: payload.byteLength,
  sha256: digest,
};

const otherSpaceEntry: ReusableArtifactEntry = {
  id: "art-other-space",
  spaceId: "space-2",
  ownerUserId: "user-1",
  sharedInSpace: true,
  name: "Other-Report.pdf",
  mimeType: "application/pdf",
  sizeBytes: payload.byteLength,
  sha256: digest,
};

describe("computeArtifactDigest", () => {
  it("computes a deterministic lowercase SHA-256 hex digest", () => {
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(computeArtifactDigest(payload)).toBe(digest);
  });
});

describe("findReusableArtifact", () => {
  it("reuses a matching artifact within the same Space and access scope", () => {
    expect(
      findReusableArtifact({
        spaceId: "space-1",
        callerUserId: "user-1",
        sha256: digest.toUpperCase(),
        sizeBytes: payload.byteLength,
        entries: [otherSpaceEntry, privateOtherUser, ownEntry],
      }),
    ).toEqual(ownEntry);
  });

  it("never reuses another user's private artifact or another Space's artifact", () => {
    expect(
      findReusableArtifact({
        spaceId: "space-1",
        callerUserId: "user-1",
        sha256: digest,
        sizeBytes: payload.byteLength,
        entries: [otherSpaceEntry, privateOtherUser],
      }),
    ).toBeNull();
  });

  it("requires matching byte size in addition to digest", () => {
    expect(
      findReusableArtifact({
        spaceId: "space-1",
        callerUserId: "user-1",
        sha256: digest,
        sizeBytes: payload.byteLength + 1,
        entries: [ownEntry],
      }),
    ).toBeNull();
  });
});

describe("matchArtifactsByName", () => {
  it("returns accessible matching artifacts scoped to the Space", () => {
    expect(
      matchArtifactsByName({
        spaceId: "space-1",
        callerUserId: "user-1",
        query: "report",
        entries: [ownEntry, sharedEntry, privateOtherUser, otherSpaceEntry],
      }).map((entry) => entry.id),
    ).toEqual(["art-own", "art-shared"]);
  });

  it("respects result limits and empty queries", () => {
    expect(
      matchArtifactsByName({
        spaceId: "space-1",
        callerUserId: "user-1",
        query: "report",
        entries: [ownEntry, sharedEntry],
        limit: 1,
      }),
    ).toEqual([ownEntry]);
    expect(
      matchArtifactsByName({
        spaceId: "space-1",
        callerUserId: "user-1",
        query: "   ",
        entries: [ownEntry],
      }),
    ).toEqual([]);
  });
});
