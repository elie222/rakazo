ALTER TABLE "bots"
  ADD COLUMN "speakInInternalMeetings" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "speakInExternalMeetings" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "meeting_calendar_bookings" ADD COLUMN "internalMeeting" BOOLEAN NOT NULL DEFAULT false;
