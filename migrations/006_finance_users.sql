-- Already present on your database; this only creates it where it is missing.
CREATE TABLE IF NOT EXISTS finance_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'verifier' CHECK (role IN ('verifier','treasurer','admin')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
