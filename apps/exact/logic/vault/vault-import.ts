import type { RpcOutput, VaultCsv, VaultImportCount, VaultImportResult } from "@rakazo/contracts";
import {
  newVaultImportRows,
  parseVaultCsv,
  sendVaultImport,
  VAULT_IMPORT_FILE_LIMIT,
  vaultImportCounts,
  vaultImportProblems,
} from "@rakazo/contracts/vault-import";
import { vaultImportProblemList } from "@rakazo/core/vault";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { ApiError, rethrowBake, rpc } from "../api/client.ts";
import type { VaultTarget } from "./vault-target.ts";
import { vaultTarget } from "./vault-target.ts";

type Review = Result<"vaultImportReview">;

// Each login is encrypted and saved in turn, so a batch takes a few seconds.
const IMPORT_TIMEOUT_MS = 120_000;

const COUNT_LABELS: Record<VaultImportCount, string> = {
  added: "Added",
  toAdd: "To add",
  duplicate: "Already saved",
  repeat: "Repeated in the file",
  notHttps: "Not on an HTTPS site",
  noPassword: "No password",
  full: "Vault full",
  notSaved: "Not saved",
};

const REASONS = {
  notHttps: COUNT_LABELS.notHttps,
  noPassword: COUNT_LABELS.noPassword,
  duplicate: COUNT_LABELS.duplicate,
  repeat: COUNT_LABELS.repeat,
  invalid: COUNT_LABELS.notSaved,
  limit: COUNT_LABELS.full,
};

const FILE_PROBLEMS = {
  too_large: "This file is too large to import.",
  unreadable: "This file can't be read as CSV.",
  no_logins: "No website and password columns found.",
};

const NONE: Review = { error: "", counts: [], problems: [], rows: 0, done: false };

/** Read on this device: the export itself is never uploaded. */
async function readCsv(storage: Storage, path: string): Promise<VaultCsv> {
  try {
    if ((await storage.fs.stat(path)).size > VAULT_IMPORT_FILE_LIMIT) return { error: "too_large" };
    const bytes = new Uint8Array(await storage.fs.readFile(path));
    // Text that is not UTF-8 would import mangled passwords, so it is refused instead.
    return parseVaultCsv(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    rethrowBake(error);
    return { error: "unreadable" };
  }
}

/** The plan against the Vault as it is after a failed import, which may have saved some rows first. */
async function replanned(
  store: Store,
  csv: Extract<VaultCsv, { rows: unknown }>,
  plan: ReturnType<typeof newVaultImportRows>,
  { scope, request }: VaultTarget,
) {
  try {
    return newVaultImportRows(
      csv.rows,
      await rpc(store, "vault/list", { scope }, request),
      csv.lines,
    );
  } catch (failure) {
    rethrowBake(failure);
    return plan;
  }
}

/** The review of an export, planned against the Vault as it is now; with `result`, what it saved. */
async function review(
  store: Store,
  storage: Storage,
  path: string,
  send: boolean,
  target: VaultTarget,
): Promise<Review> {
  if (!path) return NONE;
  const csv = await readCsv(storage, path);
  if ("error" in csv) return { ...NONE, error: FILE_PROBLEMS[csv.error] };
  const { scope, request } = target;
  let saved: RpcOutput<"vault/list">;
  try {
    saved = await rpc(store, "vault/list", { scope }, request);
  } catch (failure) {
    rethrowBake(failure);
    // A review shows the read's failure as its own; an import keeps the review and says why.
    if (!send) throw failure;
    return { ...NONE, error: failure instanceof ApiError ? failure.message : "Could not import." };
  }
  let plan = newVaultImportRows(csv.rows, saved, csv.lines);
  let result: VaultImportResult | undefined;
  let error = "";
  if (send) {
    try {
      result = await sendVaultImport(plan.rows, (rows) =>
        rpc(store, "vault/import", { scope, rows }, { ...request, timeout: IMPORT_TIMEOUT_MS }),
      );
    } catch (failure) {
      rethrowBake(failure);
      // A server from before import has no such call; any other may have saved some first.
      error =
        failure instanceof ApiError && failure.code === "NOT_FOUND"
          ? "Update your server to import logins."
          : `${failure instanceof ApiError ? failure.message : "Could not import."}\nSome logins may have been saved. Importing the file again skips them.`;
      plan = await replanned(store, csv, plan, target);
    }
  }
  const { shown, more } = vaultImportProblemList(vaultImportProblems(csv.problems, plan, result));
  return {
    error,
    counts: vaultImportCounts(csv.skipped, plan, result).map(([key, count]) => ({
      key,
      label: COUNT_LABELS[key],
      count,
    })),
    // By row and site, never by username.
    problems: [
      ...shown.map(({ line, label, reason }) =>
        [`Row ${line}`, label, REASONS[reason]].filter(Boolean).join(", "),
      ),
      ...(more > 0 ? [`And ${more} more`] : []),
    ],
    rows: plan.rows.length,
    done: result !== undefined,
  };
}

export const vaultImportSources: Pick<Sources, "vaultImportReview" | "importVault"> = {
  vaultImportReview: ([spaceId, path], store, storage) =>
    review(store, storage, path, false, vaultTarget(store, spaceId)),
  importVault: ([spaceId, path], store, storage) =>
    review(store, storage, path, true, vaultTarget(store, spaceId)),
};
