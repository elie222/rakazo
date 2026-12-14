-- deferred
-- The signup survey showed only on deployments with billing, which is no longer a product feature.
-- The previous release still reads and writes this table until it stops.
DROP TABLE IF EXISTS "signup_surveys";
