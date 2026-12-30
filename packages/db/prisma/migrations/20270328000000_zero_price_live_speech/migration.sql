-- Live calls reserve seconds times the rate. A free call still records its usage.
ALTER TABLE speech_costs
  DROP CONSTRAINT "speech_costs_reservedMicros_check",
  ADD CONSTRAINT "speech_costs_reservedMicros_check" CHECK (
    "reservedMicros" > 0 OR
    ("reservedMicros" = 0 AND operation = 'live' AND unit = 'seconds' AND "microsPerUnit" = 0)
  ) NOT VALID;
