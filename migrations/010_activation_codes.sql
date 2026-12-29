CREATE TABLE IF NOT EXISTS activation_codes (
  student_id TEXT PRIMARY KEY, code_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
