-- Local admission recovery is not proof of provider closure. Keep the existing status,
-- trace and quota accounting. The deployment itself does not release any call.
ALTER TABLE speaking_calls ADD COLUMN abandoned_at INTEGER
  CHECK(abandoned_at IS NULL OR (
    status IN ('uncertain','closed') AND transport_trace_id IS NOT NULL AND abandoned_at >= deadline_at
  ));

CREATE UNIQUE INDEX speaking_calls_one_unreleased
  ON speaking_calls(learner_id) WHERE status IN ('open','uncertain') AND abandoned_at IS NULL;
DROP INDEX speaking_calls_one_open;

CREATE TRIGGER speaking_call_abandonment_guard
BEFORE UPDATE OF abandoned_at ON speaking_calls
WHEN OLD.abandoned_at IS NOT NEW.abandoned_at AND NOT (
  OLD.abandoned_at IS NULL AND NEW.abandoned_at IS NOT NULL
  AND OLD.status='uncertain' AND NEW.status='uncertain'
  AND OLD.transport_trace_id IS NOT NULL AND NEW.transport_trace_id IS OLD.transport_trace_id
  AND OLD.deadline_at <= NEW.abandoned_at
)
BEGIN
  SELECT RAISE(ABORT,'Abandonment only applies once to an expired uncertain call');
END;
