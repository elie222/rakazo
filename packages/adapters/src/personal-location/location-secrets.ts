/** The run hides these wherever it stores or shows text, with and without their sign. */
export function locationSecrets(...values: string[]) {
  return [...new Set(values.flatMap((value) => [value, value.replace(/^-/, "")]))];
}
