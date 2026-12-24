import { useEffect, useRef, useState } from "react";

/** Closing a system-browser tab sends no callback. Let the user stop waiting and retry. */
export function useMcpSignIn() {
  const attempt = useRef<AbortController | null>(null);
  const [slow, setSlow] = useState(false);
  useEffect(() => () => attempt.current?.abort(), []);
  return {
    start() {
      attempt.current?.abort();
      const controller = new AbortController();
      attempt.current = controller;
      setSlow(false);
      return {
        signal: controller.signal,
        onSlow: () => setSlow(true),
        manageOnReturn: true,
      };
    },
    cancel: slow ? () => attempt.current?.abort() : undefined,
  };
}
