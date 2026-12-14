-- Additive: the previous release never reads this table.
CREATE TABLE "phone_do_not_call" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "reason" TEXT,
    "callId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "phone_do_not_call_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "phone_do_not_call_userId_number_key" ON "phone_do_not_call"("userId", "number");
CREATE INDEX "phone_do_not_call_callId_idx" ON "phone_do_not_call"("callId");

ALTER TABLE "phone_do_not_call"
    ADD CONSTRAINT "phone_do_not_call_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "phone_do_not_call"
    ADD CONSTRAINT "phone_do_not_call_callId_fkey"
    FOREIGN KEY ("callId") REFERENCES "phone_calls"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "phone_do_not_call" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "phone_do_not_call_tenant" ON "phone_do_not_call"
    USING ("userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "phone_do_not_call_system" ON "phone_do_not_call"
    USING ((SELECT app_rls_bypass()));
