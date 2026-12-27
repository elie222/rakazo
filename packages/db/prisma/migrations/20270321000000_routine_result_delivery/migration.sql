-- Existing routines and runs continue to answer in their original chat.
ALTER TABLE routines ADD COLUMN "resultDelivery" jsonb;
ALTER TABLE runs ADD COLUMN "routineDelivery" jsonb, ADD COLUMN "routineGroupsPosted" integer;
