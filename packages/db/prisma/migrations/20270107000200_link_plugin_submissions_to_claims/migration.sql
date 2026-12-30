ALTER TABLE "plugin_submissions" ADD COLUMN "pageSubmissionId" TEXT;

CREATE INDEX "plugin_submissions_pageSubmissionId_idx" ON "plugin_submissions"("pageSubmissionId");
CREATE INDEX "plugin_submissions_email_idx" ON "plugin_submissions"("email");

ALTER TABLE "plugin_submissions" ADD CONSTRAINT "plugin_submissions_pageSubmissionId_fkey"
  FOREIGN KEY ("pageSubmissionId") REFERENCES "plugin_submissions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
