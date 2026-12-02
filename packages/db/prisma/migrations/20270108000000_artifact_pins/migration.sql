-- Additive: the previous release never reads this table.
CREATE TABLE "artifact_pins" (
    "userId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "artifactId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artifact_pins_pkey" PRIMARY KEY ("userId","artifactId")
);

CREATE INDEX "artifact_pins_artifactId_idx" ON "artifact_pins"("artifactId");

ALTER TABLE "artifact_pins" ADD CONSTRAINT "artifact_pins_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "artifact_pins" ADD CONSTRAINT "artifact_pins_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "artifact_pins" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "artifact_pins_tenant" ON "artifact_pins"
    USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "artifact_pins_system" ON "artifact_pins" USING ((SELECT app_rls_bypass()));
