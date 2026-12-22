import { execFileSync } from "node:child_process";
import { createPrivateKey, sign, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AppStoreBillingProvider } from "./app-store-billing.js";
import { AppStoreEmulator } from "./app-store-emulator.js";

const store = new AppStoreEmulator();
let directory: string;
let chain: X509Certificate[];
let provider: AppStoreBillingProvider;

function issue(name: string, issuer: string | null, extensions: string) {
  const path = (file: string) => join(directory, file);
  writeFileSync(path(`${name}.ext`), extensions);
  const run = (...args: string[]) => execFileSync("openssl", args, { stdio: "ignore" });
  run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", path(`${name}.key`));
  run(
    "req",
    "-new",
    "-key",
    path(`${name}.key`),
    "-subj",
    `/CN=${name}`,
    "-out",
    path(`${name}.csr`),
  );
  run(
    ...["x509", "-req", "-in", path(`${name}.csr`), "-days", "2", "-out", path(`${name}.pem`)],
    ...["-extfile", path(`${name}.ext`), "-set_serial", String(name.length)],
    ...(issuer
      ? ["-CA", path(`${issuer}.pem`), "-CAkey", path(`${issuer}.key`)]
      : ["-signkey", path(`${name}.key`)]),
  );
  return new X509Certificate(readFileSync(path(`${name}.pem`)));
}

const CA = "basicConstraints=critical,CA:TRUE";
const RECEIPT_SIGNING = "1.2.840.113635.100.6.11.1=ASN1:NULL";

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "app-store-chain-"));
  const root = issue("root", null, CA);
  const intermediate = issue("intermediate", "root", CA);
  chain = [issue("leaf", "intermediate", RECEIPT_SIGNING), intermediate, root];
  provider = new AppStoreBillingProvider({
    ...store.config(),
    rootFingerprint: root.fingerprint256,
  });
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function notification(
  data: object = {},
  {
    certificates = chain,
    signer = "leaf",
  }: { certificates?: X509Certificate[]; signer?: string } = {},
) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const transaction = `e30.${encode({ originalTransactionId: "7" })}.AA`;
  const unsigned = `${encode({
    alg: "ES256",
    x5c: certificates.map((cert) => cert.raw.toString("base64")),
  })}.${encode({
    notificationType: "DID_RENEW",
    data: { bundleId: store.bundleId, signedTransactionInfo: transaction, ...data },
  })}`;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: createPrivateKey(readFileSync(join(directory, `${signer}.key`))),
    dsaEncoding: "ieee-p1363",
  });
  return JSON.stringify({ signedPayload: `${unsigned}.${signature.toString("base64url")}` });
}

it("names the subscription of an authentic notification and ignores the rest", async () => {
  expect(await provider.parseNotification(notification())).toEqual({
    purchaseToken: "app-store:7",
  });
  expect(await provider.parseNotification(notification({ bundleId: "com.other.app" }))).toBe(
    "ignored",
  );
  expect(await provider.parseNotification(notification({ signedTransactionInfo: undefined }))).toBe(
    "ignored",
  );
});

it("refuses anything Apple did not sign for the App Store", async () => {
  expect(await provider.parseNotification("{}")).toBeNull();
  expect(await provider.parseNotification(notification({}, { signer: "root" }))).toBeNull();
  // Trusting the real root, so this chain is a stranger's.
  const real = new AppStoreBillingProvider(store.config());
  expect(await real.parseNotification(notification())).toBeNull();
  // Apple's root signs other certificates too, such as a developer's own.
  const developer = issue("developer", "intermediate", "basicConstraints=CA:FALSE");
  expect(
    await provider.parseNotification(
      notification({}, { certificates: [developer, ...chain.slice(1)], signer: "developer" }),
    ),
  ).toBeNull();
});
