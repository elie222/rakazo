/** Desktop chat grows with the window, then stops at 80rem so lines stay readable. */
export const TRANSCRIPT_CONTENT_PADDING = "px-4 md:px-[max(1.75rem,calc((100%_-_80rem)/2))]";

/** Same column as the transcript, with the composer's own edge padding. */
export const COMPOSER_CONTENT_PADDING =
  "px-3 pb-4 pt-0 md:px-[max(1.5rem,calc((100%_-_80rem)/2))] md:pb-6";
