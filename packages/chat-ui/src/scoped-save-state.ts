export interface ScopedSaveEntry<Input, Err = Error> {
  input: Input | undefined;
  pending: boolean;
  error: Err | null;
  token: number;
}

export function startSaveEntry<Input, Err = Error>(
  input: Input,
  sensitive: boolean,
  token: number,
): ScopedSaveEntry<Input, Err> {
  return { input: sensitive ? undefined : input, pending: true, error: null, token };
}

export function finishSaveEntry<Input, Err = Error>(
  visibleInput: Input | undefined,
  error: Err | null,
  token: number,
): ScopedSaveEntry<Input, Err> {
  return { input: visibleInput, pending: false, error, token };
}

export function failAfterSavedEntry<Input, Err = Error>(
  current: ScopedSaveEntry<Input, Err> | undefined,
  settledToken: number,
  error: Err,
): ScopedSaveEntry<Input, Err> | undefined {
  if (!current || current.token !== settledToken) return current;
  return { ...current, error };
}

export function resetSaveEntry<Input, Err = Error>(
  current: ScopedSaveEntry<Input, Err> | undefined,
): ScopedSaveEntry<Input, Err> | undefined {
  return current && !current.pending ? undefined : current;
}

export function shouldSettleOnSuccess(closesScreen: boolean, shown: boolean): boolean {
  return !closesScreen || !shown;
}

export function isScopeShown(mounted: boolean, shownKey: string, saveKey: string): boolean {
  return mounted && shownKey === saveKey;
}
