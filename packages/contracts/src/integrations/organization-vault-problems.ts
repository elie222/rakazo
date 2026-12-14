/** Fixed server messages that are safe to show after submitting credentials for another site. */
export const organizationSignInProblems = {
  unavailable: "Protected sign-in is unavailable",
  wrongSite: "Enter a sign-in page on the saved site",
  rejected: "The protected sign-in could not finish",
  busy: "Protected sign-in is busy. Try again shortly.",
  timedOut: "Protected sign-in timed out",
  noSession: "The site returned no session data",
  sessionChanged: "The session changed while you were signing in",
  inProgress: "A protected sign-in is already in progress for this organization",
  loginMissing: "Organization login not found",
} as const;
