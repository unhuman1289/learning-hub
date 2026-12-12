-- Additive: old daily totals remain in study_time. Keep receipts with their totals in backups.
CREATE TABLE study_batches (
  user_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  PRIMARY KEY (user_id, batch_id)
);
