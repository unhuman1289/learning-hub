-- Optional operator gate for a single fixed metadata adapter. Empty by default.
-- Neither a reviewed source edition nor notebook consent can create this approval.
CREATE TABLE public_rotation_lookup_approvals (
  adapter_id TEXT PRIMARY KEY NOT NULL,
  policy_version TEXT NOT NULL,
  rights_class TEXT NOT NULL CHECK(rights_class='public-link-metadata-only'),
  approved_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK(expires_at>approved_at)
);
-- One fetch attempt per approved adapter/Berlin week across all notebooks.
-- Only verified public metadata may enter the receipt; no learner or notebook IDs.
CREATE TABLE public_rotation_lookup_runs (
  adapter_id TEXT NOT NULL,
  week TEXT NOT NULL,
  request_token TEXT NOT NULL UNIQUE,
  claimed_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK(status IN ('started','verified','cancelled','unavailable')),
  metadata TEXT CHECK(metadata IS NULL OR (json_valid(metadata) AND json_type(metadata)='object')),
  PRIMARY KEY(adapter_id,week)
);
