-- Additive. Amounts that belong to one student (graduates, anyone held back) stay fixed here.
CREATE TABLE IF NOT EXISTS frozen_dues (
  student_id UUID NOT NULL, due_level INT NOT NULL, amount_ngn INT NOT NULL, session_label TEXT NOT NULL, amount_words TEXT NOT NULL,
  PRIMARY KEY (student_id, due_level)
);
CREATE TABLE IF NOT EXISTS session_rollovers (
  label TEXT PRIMARY KEY, started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), snapshot JSONB NOT NULL
);
CREATE OR REPLACE VIEW student_amounts AS
  SELECT s.id AS student_id, s.current_level AS entry_level, c.due_level::int AS due_level, c.amount_ngn::int AS amount_ngn, c.session_label::text AS session_label, c.amount_words::text AS amount_words
  FROM students s JOIN cohort_dues c ON c.entry_level = s.current_level AND c.due_level <= s.current_level
  WHERE NOT EXISTS (SELECT 1 FROM frozen_dues f WHERE f.student_id = s.id)
  UNION ALL
  SELECT s.id, s.current_level, f.due_level, f.amount_ngn, f.session_label, f.amount_words FROM students s JOIN frozen_dues f ON f.student_id = s.id;
