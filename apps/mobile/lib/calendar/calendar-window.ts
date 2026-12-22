import { startOfDayLocal } from "@rakazo/core";
import { useEffect, useMemo, useState } from "react";

function startOfToday() {
  return startOfDayLocal(new Date());
}

export function useCalendarWindow(focused: boolean, foreground: boolean) {
  const [today, setToday] = useState(startOfToday);
  const [eventStart, setEventStart] = useState<Date | null>(null);

  function resetWindow() {
    setToday(startOfToday());
    setEventStart(null);
  }

  useEffect(() => {
    if (focused) setEventStart(null);
  }, [focused]);

  useEffect(() => {
    if (focused && foreground) {
      const next = startOfToday();
      setToday((previous) => (previous.getTime() === next.getTime() ? previous : next));
    }
  }, [focused, foreground]);

  // Travel can change the saved event's local day while the screen stays mounted.
  const midnight = eventStart ? startOfDayLocal(eventStart).getTime() : today.getTime();
  const windowStart = useMemo(() => new Date(midnight), [midnight]);
  return { windowStart, setEventStart, resetWindow };
}
