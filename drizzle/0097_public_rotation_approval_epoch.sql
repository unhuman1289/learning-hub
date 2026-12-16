-- Revocation/regrant changes the authorization generation even with identical
-- operator fields. A receipt without a current generation is audit-only.
CREATE TABLE public_rotation_lookup_approval_epochs (
  adapter_id TEXT PRIMARY KEY NOT NULL,
  epoch TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))) CHECK(length(epoch)=32)
);
INSERT INTO public_rotation_lookup_approval_epochs(adapter_id)
SELECT adapter_id FROM public_rotation_lookup_approvals;
ALTER TABLE public_rotation_lookup_runs ADD COLUMN approval_epoch TEXT;

CREATE TRIGGER public_rotation_lookup_epoch_insert
AFTER INSERT ON public_rotation_lookup_approvals
BEGIN
  INSERT OR REPLACE INTO public_rotation_lookup_approval_epochs(adapter_id) VALUES(NEW.adapter_id);
END;

CREATE TRIGGER public_rotation_lookup_epoch_change
AFTER UPDATE ON public_rotation_lookup_approvals
BEGIN
  DELETE FROM public_rotation_lookup_approval_epochs WHERE adapter_id=OLD.adapter_id;
  INSERT OR REPLACE INTO public_rotation_lookup_approval_epochs(adapter_id) VALUES(NEW.adapter_id);
END;

CREATE TRIGGER public_rotation_lookup_epoch_delete
AFTER DELETE ON public_rotation_lookup_approvals
BEGIN
  DELETE FROM public_rotation_lookup_approval_epochs WHERE adapter_id=OLD.adapter_id;
END;
