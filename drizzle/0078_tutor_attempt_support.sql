-- NULL identifies historical turns. The empty string is the slot before the first attempt.
ALTER TABLE tutor_turns ADD COLUMN after_attempt_id TEXT;
ALTER TABLE tutor_turns ADD COLUMN help_delivered INTEGER NOT NULL DEFAULT 0 CHECK(help_delivered IN (0,1));
