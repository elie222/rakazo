/** A call's length as m:ss, the same in the call, its bars and a past call's card. */
export function callClock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
