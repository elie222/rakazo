ALTER TABLE "user" ADD COLUMN "serverAdmin" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "user_server_admin_idx" ON "user" ("id") WHERE "serverAdmin";
