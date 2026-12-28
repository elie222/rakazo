-- MCP refresh tokens whose sign-in was revoked stayed stored and were refused only because the
-- access token named no session. Access no longer depends on that, so delete them first. Clients
-- whose session had merely expired connect once more.
DELETE FROM "oauthRefreshToken" WHERE "sessionId" IS NULL;
