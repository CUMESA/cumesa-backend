CREATE TABLE IF NOT EXISTS assistance_requests (
  id BIGSERIAL PRIMARY KEY, student_id TEXT NOT NULL, due_level INT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('debited','unavailable','arrangement','other')), message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined','used')),
  officer TEXT, officer_note TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_request ON assistance_requests (student_id, due_level) WHERE status IN ('pending','approved');
