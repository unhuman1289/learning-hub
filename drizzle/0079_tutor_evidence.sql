-- NULL identifies turns written before evidence was classified.
ALTER TABLE tutor_turns ADD COLUMN evidence TEXT CHECK(evidence IN ('none','verified','uncertain'));
ALTER TABLE attempts ADD COLUMN tutor_evidence TEXT NOT NULL DEFAULT 'none' CHECK(tutor_evidence IN ('none','verified','uncertain'));
