/** Whether this tab is on screen, for work that should pause while it is not. */
export const appVisible = {
  now: () => !document.hidden,
  watch: (listener: (visible: boolean) => void) => {
    const onChange = () => listener(!document.hidden);
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  },
};
