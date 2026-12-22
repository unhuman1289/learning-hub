-- Creation receipts for native extended Listening voices. Legacy assets stay unclassified.
CREATE TABLE listening_original_voices (
  hash text PRIMARY KEY NOT NULL REFERENCES audio_assets(hash),
  object_key text NOT NULL UNIQUE,
  object_version text NOT NULL CHECK (length(object_version) > 0),
  byte_sha256 text NOT NULL CHECK (length(byte_sha256) = 64 AND byte_sha256 NOT GLOB '*[^0-9a-f]*'),
  bytes integer NOT NULL CHECK (bytes > 0),
  voice_role text NOT NULL CHECK (voice_role IN ('f','m')),
  scope text NOT NULL CHECK (scope = 'lesson-listening-extended')
);
--> statement-breakpoint
CREATE TRIGGER listening_original_voice_frozen BEFORE UPDATE ON listening_original_voices
BEGIN SELECT RAISE(ABORT,'listening_original_voice_frozen'); END;
