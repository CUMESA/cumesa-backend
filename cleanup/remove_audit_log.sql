-- Run by hand AFTER migration 003. It refuses to remove the old table if any entry was not copied.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM audit_log o WHERE NOT EXISTS (
       SELECT 1 FROM audit_logs n WHERE n.actor_id = o.actor AND n.action = o.action
       AND n.target_id = COALESCE(o.entity_id, '') AND n.created_at = o.created_at)) THEN
    RAISE EXCEPTION 'Some audit_log entries are not in audit_logs yet. Nothing was removed.';
  END IF;
  DROP TABLE audit_log;
END $$;
