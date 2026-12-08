import * as z from "zod";

export const SIGNUP_SURVEY_USES = ["personal", "work", "both"] as const;
export const SIGNUP_SURVEY_TEAM_SIZES = ["1", "2-10", "11-50", "51-200", "201+"] as const;
export const SIGNUP_SURVEY_REASON_MAX = 2000;
export const SIGNUP_SURVEY_SOURCE_MAX = 500;

/** Team sizes as shown: en dashes for ranges, and the open-ended bucket as "200+". */
export function signupSurveyTeamSizeLabel(size: (typeof SIGNUP_SURVEY_TEAM_SIZES)[number]): string {
  return size === "201+" ? "200+" : size.replace("-", "–");
}

/** Every answer is optional; an empty survey records that the user skipped it. */
export const SignupSurveySchema = z.object({
  reason: z.string().trim().max(SIGNUP_SURVEY_REASON_MAX).optional(),
  use: z.enum(SIGNUP_SURVEY_USES).optional(),
  /** Only kept when the survey asks it; see signupSurveyAsksTeamSize. */
  teamSize: z.enum(SIGNUP_SURVEY_TEAM_SIZES).optional(),
  source: z.string().trim().max(SIGNUP_SURVEY_SOURCE_MAX).optional(),
});
export type SignupSurvey = z.infer<typeof SignupSurveySchema>;

export function signupSurveyAsksTeamSize(use: SignupSurvey["use"]): boolean {
  return use === "work" || use === "both";
}

export type SignupSurveyTeamSize = (typeof SIGNUP_SURVEY_TEAM_SIZES)[number];

export const SIGNUP_SURVEY_TEAM_SIZE_CHOICES = SIGNUP_SURVEY_TEAM_SIZES.map((key) => ({
  key,
  label: signupSurveyTeamSizeLabel(key),
}));

const EMAIL_TOKEN = /^[\p{L}\p{N}._%+-]+@(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}$/u;
const LEADING_PUNCTUATION = new Set(["(", "[", "{", "<", '"', "'"]);
const TRAILING_PUNCTUATION = new Set([")", "]", "}", ">", '"', "'", ".", ",", ";", ":", "!", "?"]);

function redactEmailToken(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && LEADING_PUNCTUATION.has(token[start]!)) start += 1;
  while (end > start && TRAILING_PUNCTUATION.has(token[end - 1]!)) end -= 1;
  const core = token.slice(start, end);
  if (!EMAIL_TOKEN.test(core)) return token;
  return `${token.slice(0, start)}[redacted-email]${token.slice(end)}`;
}

function sanitizeSurveyAnalyticsText(
  value: string | null | undefined,
  maxLength: number,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed
    .split(/(\s+)/)
    .map((part) => (part.includes("@") ? redactEmailToken(part) : part))
    .join("")
    .slice(0, maxLength);
}

/** Redacts email addresses from free-text signup survey answers before analytics export. */
export function signupSurveyAnalyticsText(answers: {
  reason?: string | null;
  source?: string | null;
}): { reason?: string; surveySource?: string } {
  const reason = sanitizeSurveyAnalyticsText(answers.reason, SIGNUP_SURVEY_REASON_MAX);
  const surveySource = sanitizeSurveyAnalyticsText(answers.source, SIGNUP_SURVEY_SOURCE_MAX);
  return {
    ...(reason ? { reason } : {}),
    ...(surveySource ? { surveySource } : {}),
  };
}

/** Trimmed answers with blanks left out; team size only counts when it was asked. */
export function signupSurveyAnswers(form: {
  reason: string;
  use?: SignupSurvey["use"];
  teamSize?: SignupSurveyTeamSize;
  source: string;
}): SignupSurvey {
  const reason = form.reason.trim();
  const source = form.source.trim();
  return {
    ...(reason ? { reason } : {}),
    ...(form.use ? { use: form.use } : {}),
    ...(signupSurveyAsksTeamSize(form.use) && form.teamSize ? { teamSize: form.teamSize } : {}),
    ...(source ? { source } : {}),
  };
}
