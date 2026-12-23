-- Immutable in-DB witnesses for future lesson-scoped audio. The store is
-- unchanged. No existing keys are adopted; nothing is deleted or re-written.
CREATE TABLE scoped_audio_versions (
  hash text PRIMARY KEY NOT NULL REFERENCES audio_assets(hash),
  lesson_id text NOT NULL CHECK (length(lesson_id)=24 AND substr(lesson_id,1,4)='les_' AND substr(lesson_id,5) NOT GLOB '*[^0-9a-f]*'),
  object_key text NOT NULL UNIQUE,
  object_version text NOT NULL CHECK (length(object_version)>0),
  byte_sha256 text NOT NULL CHECK (length(byte_sha256)=64 AND byte_sha256 NOT GLOB '*[^0-9a-f]*'),
  bytes integer NOT NULL CHECK (bytes>0),
  voice_role text NOT NULL CHECK (voice_role IN ('f','m')),
  origin_job_id text NOT NULL CHECK (length(origin_job_id)>0),
  CHECK (object_key IN ('audio/'||lesson_id||'/'||hash||'.wav',
                        'audio/'||lesson_id||'/'||hash||'.aac',
                        'audio/'||lesson_id||'/'||hash||'.m4a'))
);
--> statement-breakpoint
CREATE TRIGGER scoped_audio_version_immutable BEFORE UPDATE ON scoped_audio_versions
BEGIN SELECT RAISE(ABORT,'scoped_audio_version_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER scoped_audio_version_link BEFORE INSERT ON scoped_audio_versions
WHEN NOT EXISTS(SELECT 1 FROM audio_assets a JOIN audio_asset_digests d ON d.hash=a.hash
  WHERE a.hash=NEW.hash AND a.r2_key=NEW.object_key AND a.bytes=NEW.bytes
    AND a.created_job_id=NEW.origin_job_id AND d.byte_sha256=NEW.byte_sha256)
BEGIN SELECT RAISE(ABORT,'scoped_audio_version_link'); END;
