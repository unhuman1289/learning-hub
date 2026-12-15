-- Explicit learner acknowledgement. Existing turns and attempts stay unchanged.
ALTER TABLE tutor_turns ADD COLUMN confirmed_at TEXT;
