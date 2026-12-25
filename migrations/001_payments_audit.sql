-- Additive only: creates new tables, never alters or deletes existing records.
CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY, actor_type TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, entity_id TEXT, details JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS payments (
  id BIGSERIAL PRIMARY KEY, reference TEXT UNIQUE NOT NULL, student_id TEXT NOT NULL, due_level INT NOT NULL,
  amount_kobo BIGINT NOT NULL, charge_kobo BIGINT NOT NULL, fee_bearer TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','success','failed','abandoned','mismatch','duplicate')),
  channel TEXT, authorization_url TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS one_success_per_due ON payments (student_id, due_level) WHERE status = 'success';
CREATE UNIQUE INDEX IF NOT EXISTS one_open_per_due ON payments (student_id, due_level) WHERE status = 'pending';
