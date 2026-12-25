-- Copies audit_log history into audit_logs. Removes nothing; safe to run more than once.
DO $$
BEGIN
  IF to_regclass('public.audit_log') IS NOT NULL THEN
    INSERT INTO audit_logs (actor_type, actor_id, action, target_type, target_id, metadata, created_at)
    SELECT o.actor_type, o.actor, o.action,
           CASE WHEN o.action LIKE 'payment\_%' THEN 'payment' ELSE 'payment_claim' END,
           COALESCE(o.entity_id, ''), COALESCE(o.details, '{}'::jsonb), o.created_at
    FROM audit_log o
    WHERE NOT EXISTS (SELECT 1 FROM audit_logs n WHERE n.actor_id = o.actor AND n.action = o.action
                      AND n.target_id = COALESCE(o.entity_id, '') AND n.created_at = o.created_at);
  END IF;
END $$;
