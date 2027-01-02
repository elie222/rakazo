-- Trial use survives account deletion. Retain only digests, without an account link.
CREATE TABLE "trial_card_claims" (
    "cardDigest" TEXT PRIMARY KEY,
    "trialDigest" TEXT NOT NULL
);
