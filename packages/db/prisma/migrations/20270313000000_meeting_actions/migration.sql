ALTER TABLE "space_policies" ADD COLUMN "meetingActions" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "runs" ADD COLUMN "meetingSessionId" TEXT;
ALTER TABLE "runs" ADD CONSTRAINT "runs_meetingSessionId_fkey" FOREIGN KEY ("meetingSessionId") REFERENCES "meeting_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "runs_meetingSessionId_idx" ON "runs"("meetingSessionId");
