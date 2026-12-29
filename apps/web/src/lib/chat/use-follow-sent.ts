import { useLayoutEffect, useReducer, useRef } from "react";

/**
 * Runs `follow` after each message sent: by the composer, which counts them in `followRequest`, or
 * as a pin from a model's card in the chat, which calls what this returns.
 */
export function useFollowSent(followRequest: number, follow: () => void) {
  const [pinsSent, onPinSent] = useReducer((count: number) => count + 1, 0);
  const sent = followRequest + pinsSent;
  const followed = useRef(sent);
  useLayoutEffect(() => {
    if (followed.current === sent) return;
    followed.current = sent;
    follow();
  });
  return onPinSent;
}
