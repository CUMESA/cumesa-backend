-- Additive: a password table, and a column for the date the money was sent.
CREATE TABLE IF NOT EXISTS student_accounts (
  student_id TEXT PRIMARY KEY, email TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS student_accounts_email ON student_accounts (LOWER(email));
ALTER TABLE payment_claims ADD COLUMN IF NOT EXISTS paid_on DATE;
