import { ClientError } from "@rakazo/core";

const MAX_RECALL_BANKS = 10;
const RECALL_BANK = /^[^\s/?#%\\,]{1,256}$/;
// Space IDs include legacy identifiers, so the whole generated namespace is reserved.
const RESERVED_BANK = /^rakazo-/i;

export function parseRecallBanks(value: string | undefined): string[] {
  const banks = [
    ...new Set(
      (value ?? "")
        .split(",")
        .map((bank) => bank.trim())
        .filter(Boolean),
    ),
  ];
  if (banks.some((bank) => !RECALL_BANK.test(bank))) {
    throw new ClientError("BAD_REQUEST", "recallBanks may not contain spaces, /, ?, #, % or \\");
  }
  if (banks.some((bank) => bank === "." || bank === "..")) {
    throw new ClientError("BAD_REQUEST", "recallBanks may not include . or ..");
  }
  // Rakazo's own banks are recalled automatically; another Space's must never be named.
  if (banks.some((bank) => RESERVED_BANK.test(bank))) {
    throw new ClientError("BAD_REQUEST", "Bank names starting with rakazo- are reserved.");
  }
  if (banks.length > MAX_RECALL_BANKS)
    throw new ClientError("BAD_REQUEST", "recallBanks may list at most 10 banks");
  return banks;
}
