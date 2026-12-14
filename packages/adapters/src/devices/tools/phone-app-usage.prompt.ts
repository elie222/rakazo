export const NO_GRANTED_PHONE =
  "No paired phone lets bots read app usage. Ask the user to turn it on in Autobots's settings on their phone.";

export function choosePhoneError(
  phones: readonly { id: string; name: string }[],
  requested: string | undefined,
): string {
  const listed = phones.map((phone) => `${phone.name} (${phone.id})`).join(", ");
  return requested
    ? `No single paired phone matches "${requested}". Pass one of these as phone: ${listed}.`
    : `The user has more than one paired phone. Ask which one, then pass it as phone: ${listed}.`;
}
