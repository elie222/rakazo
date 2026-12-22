import { startOfDayLocal } from "@rakazo/core";
import { useEffect, useState } from "react";

function startOfToday() {
  return startOfDayLocal(new Date());
}

export function useCalendarWindow(focused: boolean, foreground: boolean) {
  const [today, setToday] = useState(startOfToday);
  const [eventDay, setEventDay] = useState<Date | null>(null);

  function resetWindow() {
    setToday(startOfToday());
    setEventDay(null);
  }

  useEffect(() => {
    if (focused) setEventDay(null);
  }, [focused]);

  useEffect(() => {
    if (focused && foreground) {
      const next = startOfToday();
      setToday((previous) => (previous.getTime() === next.getTime() ? previous : next));
    }
  }, [focused, foreground]);

  return { windowStart: eventDay ?? today, setEventDay, resetWindow };
}
