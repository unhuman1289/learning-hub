-- Byte digests come from an authorized upload, never from the destination object.
CREATE TABLE audio_asset_digests (
  hash TEXT PRIMARY KEY NOT NULL REFERENCES audio_assets(hash) ON DELETE CASCADE,
  byte_sha256 TEXT NOT NULL CHECK(length(byte_sha256)=64 AND byte_sha256 NOT GLOB '*[^0-9a-f]*')
);
--> statement-breakpoint
CREATE TRIGGER audio_asset_digest_frozen BEFORE UPDATE ON audio_asset_digests
BEGIN SELECT RAISE(ABORT,'audio_asset_digest_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER audio_asset_digest_replacement BEFORE INSERT ON audio_asset_digests
WHEN EXISTS(SELECT 1 FROM audio_asset_digests WHERE hash=NEW.hash AND byte_sha256<>NEW.byte_sha256)
BEGIN SELECT RAISE(ABORT,'audio_asset_digest_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER audio_asset_digest_delete BEFORE DELETE ON audio_asset_digests
WHEN EXISTS(SELECT 1 FROM audio_assets WHERE hash=OLD.hash)
BEGIN SELECT RAISE(ABORT,'audio_asset_digest_frozen'); END;
