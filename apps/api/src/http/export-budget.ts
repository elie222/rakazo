/** Count JSON content as it arrives. The final encoder still checks framing and indentation. */
export function exportBudget(bytes: number, tooLarge: () => Error) {
  return (value: unknown) => {
    bytes -= Buffer.byteLength(JSON.stringify(value));
    if (bytes < 0) throw tooLarge();
  };
}
