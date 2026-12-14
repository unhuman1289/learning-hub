ALTER TABLE speaking_calls ADD COLUMN close_only INTEGER NOT NULL DEFAULT 0 CHECK (close_only IN (0, 1));
