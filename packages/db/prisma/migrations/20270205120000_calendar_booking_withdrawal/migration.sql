ALTER TABLE "meeting_calendar_bookings"
  ADD COLUMN "seriesId" TEXT,
  ADD COLUMN "withdrawn" BOOLEAN NOT NULL DEFAULT false;
