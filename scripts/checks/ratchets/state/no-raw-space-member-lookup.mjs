export const message =
  "Check Space membership with `isSpaceMember`, `requireSpaceMember`, `spaceMemberRole`, `isSpaceOwner`, or `ownerStillActive` from @rakazo/db (packages/db/src/spaces/space-members.ts) instead of calling `spaceMember.findUnique` or `spaceMember.findFirst` directly.";

export const include = ["{apps,packages}/*/src/**/*.{ts,tsx,mts,cts}"];

export const exclude = ["**/*.{test,spec}.*", "packages/db/src/spaces/**"];

export const pattern = /\bspaceMember\.find(?:Unique|First)\(/g;
