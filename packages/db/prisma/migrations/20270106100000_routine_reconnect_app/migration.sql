-- Additive: the previous release never reads or writes this column.
ALTER TABLE "routines" ADD COLUMN "reconnectApp" JSONB;
