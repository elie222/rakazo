-- Scan existing rows after releasing the exclusive lock from replacing the check.
ALTER TABLE speech_costs VALIDATE CONSTRAINT "speech_costs_reservedMicros_check";
