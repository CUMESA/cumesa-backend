// Read-only views over the existing student, due and claim records. Nothing is copied or stored.
import { readHistory } from "./history.js";

const state = (r) => (r.verified || r.online || ["paid", "verified"].includes(r.listed) ? "paid" : r.pending || r.listed === "pending_confirmation" ? "awaiting" : "unpaid");

export function registerOverview(app, { pool, requireFinanceAuth }) {
  const safely = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error("Overview error:", err.message);
      res.status(500).json({ error: "Couldn’t load the student records." });
    }
  };

  app.get("/api/finance/overview", requireFinanceAuth, safely(async (_req, res) => {
    const rows = (await pool.query(`
      SELECT s.id, s.reg_no, s.full_name, s.current_level AS level, cd.session_label AS session, LOWER(l.status) AS listed, c.verified, c.pending,
        EXISTS (SELECT 1 FROM payments p WHERE p.student_id = s.id::text AND p.due_level = s.current_level AND p.status = 'success') AS online
      FROM students s
      LEFT JOIN cohort_dues cd ON cd.entry_level = s.current_level AND cd.due_level = s.current_level
      LEFT JOIN student_level_dues l ON UPPER(l.reg_no) = UPPER(s.reg_no) AND l.due_level = s.current_level
      LEFT JOIN LATERAL (
        SELECT BOOL_OR(LOWER(pc.status) = 'verified') AS verified, BOOL_OR(LOWER(pc.status) = 'pending') AS pending
        FROM payment_claims pc JOIN student_dues d ON d.id::text = pc.due_id::text
        WHERE pc.student_id = s.id AND d.level = s.current_level
      ) c ON TRUE
      WHERE s.status = 'active' ORDER BY s.full_name`)).rows;
    res.json({ students: rows.map((r) => ({ id: r.id, reg_no: r.reg_no, name: r.full_name, level: r.level, session: r.session, status: r.session ? state(r) : "nodue",
      earlier: !r.verified && !r.online && ["paid", "verified"].includes(r.listed) })) });
  }));

  app.get("/api/finance/students/:id", requireFinanceAuth, safely(async (req, res) => {
    const student = (await pool.query("SELECT id, reg_no, matric_no, full_name, current_level FROM students WHERE id::text = $1", [req.params.id])).rows[0];
    if (!student) return res.status(404).json({ error: "Student not found." });
    const claims = (await pool.query(`SELECT pc.id, d.level, LOWER(pc.status) AS status, pc.amount_kobo / 100 AS amount, pc.payment_ref, pc.submitted_at, pc.rejection_reason
      FROM payment_claims pc LEFT JOIN student_dues d ON d.id::text = pc.due_id::text WHERE pc.student_id = $1 ORDER BY pc.submitted_at DESC`, [student.id])).rows;
    const dues = (await pool.query(`SELECT c.due_level AS level, c.amount_ngn AS amount, c.session_label AS session, LOWER(l.status) AS listed
      FROM student_amounts c LEFT JOIN student_level_dues l ON UPPER(l.reg_no) = UPPER($2) AND l.due_level = c.due_level
      WHERE c.student_id = $1 ORDER BY c.due_level DESC`, [student.id, student.reg_no])).rows;
    const history = (await pool.query(`SELECT action, actor_id, target_id, created_at FROM audit_logs WHERE (target_type = 'payment_claim' AND target_id = ANY($1))
      OR (target_type = 'student' AND split_part(target_id, ':', 1) = $2) ORDER BY id DESC`, [claims.map((c) => String(c.id)), String(student.id)])).rows;
    const events = await readHistory(pool, "((a.target_type = 'payment_claim' AND a.target_id = ANY($1)) OR (a.target_type IN ('student', 'student_account') AND split_part(a.target_id, ':', 1) = $2))", [claims.map((c) => String(c.id)), String(student.id)]);
    res.json({ student, claims, events, dues: dues.map((d) => {
      const own = claims.filter((c) => c.level === d.level);
      const verified = own.some((c) => c.status === "verified");
      const removed = history.find((h) => h.target_id === `${student.id}:${d.level}`)?.action === "roster_paid_removed";
      return { removed, level: d.level, amount: d.amount, session: d.session, status: state({ verified, pending: own.some((c) => c.status === "pending"), listed: d.listed }), earlier: !verified && ["paid", "verified"].includes(d.listed) };
    }) });
  }));
}
