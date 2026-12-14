-- deferred
-- Billing, model credits, referrals and access grants are no longer product features. The previous
-- release still reads and writes these tables until it stops. The audit triggers on usage_records
-- write to billing_audit_events, so they go first.
DROP TRIGGER IF EXISTS usage_audit_revision ON usage_records;
DROP TRIGGER IF EXISTS usage_audit_write ON usage_records;
DROP TABLE IF EXISTS model_credit_lots;
DROP TABLE IF EXISTS model_credit_entries;
DROP TABLE IF EXISTS model_credit_accounts;
DROP TABLE IF EXISTS free_byok_tiers;
DROP TABLE IF EXISTS billing_audit_events;
DROP TABLE IF EXISTS billing_accounts;
DROP TABLE IF EXISTS referral_codes;
DROP TABLE IF EXISTS referrals;
DROP TABLE IF EXISTS partner_sales;
DROP TABLE IF EXISTS access_grants;
DROP TABLE IF EXISTS computer_allowance_grants;
DROP FUNCTION IF EXISTS billing_audit_account_closed();
DROP FUNCTION IF EXISTS billing_audit_credit();
DROP FUNCTION IF EXISTS billing_audit_lot();
DROP FUNCTION IF EXISTS billing_audit_usage();
DROP FUNCTION IF EXISTS billing_audit_revision();
DROP FUNCTION IF EXISTS billing_audit_immutable();
DROP FUNCTION IF EXISTS billing_credit_identity_immutable();
ALTER TABLE "user" DROP COLUMN IF EXISTS "modelCreditCapMicros";
ALTER TABLE "user" DROP COLUMN IF EXISTS "billingTrialUsedAt";
ALTER TABLE "user" DROP COLUMN IF EXISTS "byokTrialUsedAt";
ALTER TABLE "user" DROP COLUMN IF EXISTS "modelCreditGrantedAt";
ALTER TABLE "user" DROP COLUMN IF EXISTS "byokTrialCheckoutOrganizationId";
ALTER TABLE "user" DROP COLUMN IF EXISTS "byokTrialCheckoutExpiresAt";
ALTER TABLE "deployment_settings" DROP COLUMN IF EXISTS "modelCreditsEnabled";
ALTER TABLE "user" DROP COLUMN IF EXISTS "signupPartnerClickId";
DROP TABLE IF EXISTS media_charges;
