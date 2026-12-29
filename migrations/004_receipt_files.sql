-- Receipts live in the database, so redeploying the server can't erase them.
CREATE TABLE IF NOT EXISTS receipt_files (
  key TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
