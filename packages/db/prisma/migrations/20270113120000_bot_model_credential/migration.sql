ALTER TABLE "bots" ADD COLUMN "modelCredentialId" TEXT;

CREATE INDEX "bots_modelCredentialId_idx" ON "bots"("modelCredentialId");

ALTER TABLE "bots" ADD CONSTRAINT "bots_modelCredentialId_fkey" FOREIGN KEY ("modelCredentialId") REFERENCES "user_model_credentials"("id") ON DELETE SET NULL ON UPDATE CASCADE;
