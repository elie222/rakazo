/** Show sender names when the thread needs to distinguish bot speakers. */
export function shouldShowBotSenderName({
  isGroup,
  hasOtherPeople = false,
  speakerBotIds,
}: {
  isGroup: boolean;
  /** Someone besides the viewer has written here. */
  hasOtherPeople?: boolean;
  speakerBotIds: readonly (string | undefined)[];
}): boolean {
  return (
    isGroup || hasOtherPeople || new Set(speakerBotIds.filter((id) => id !== undefined)).size > 1
  );
}
