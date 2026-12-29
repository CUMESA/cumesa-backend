import { audit, dueEvidence } from "./payments.js";

// Off unless switched on in .env, so students are never left without a way to pay
// The request screens are hidden for now, so claims must never be locked behind them
export const restricted = () => false;
const ACCOUNT = { bank: "Covenant Microfinance Bank", number: "0520030878", name: "CU MECHANICAL ENGINEERING STUDENT" };

// Returns the approval this claim would use up, or null. Call inside the claim transaction.
export async function findApproval(db, studentId, level) {
  const found = await db.query("SELECT id FROM assistance_requests WHERE student_id=$1 AND due_level=$2 AND status='approved' AND expires_at > NOW() FOR UPDATE", [String(studentId), level]);
  return found.rows[0]?.id || null;
}
export async function useApproval(db, id, studentId) {
  await db.query("UPDATE assistance_requests SET status='used' WHERE id=$1", [id]);
  await audit(db, "student", studentId, "assistance_used", id);
}

export function registerAssistance(app, { pool, requireStudentAuth, requireFinanceAuth, getStudentRecord }) {
  const safely = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error("Assistance error:", err.message);
      res.status(500).json({ error: "Something went wrong. Please try again." });
    }
  };

  app.get("/api/assistance", requireStudentAuth, safely(async (req, res) => {
    const rows = (await pool.query(`SELECT id, due_level, status, officer_note, expires_at, created_at, (SELECT MAX(l.created_at) FROM audit_logs l WHERE l.target_type = 'assistance_request' AND l.target_id = assistance_requests.id::text AND l.action IN ('assistance_approved','assistance_declined')) AS decided_at, (status='approved' AND expires_at > NOW()) AS usable
      FROM assistance_requests WHERE student_id=$1 ORDER BY id DESC`, [String(req.studentSession.studentId)])).rows;
    // The bank account is only sent to students who are allowed to use it
    const account = !restricted() || rows.some((r) => r.usable) ? ACCOUNT : null;
    res.json({ restricted: restricted(), account, requests: rows });
  }));

  app.post("/api/assistance", requireStudentAuth, safely(async (req, res) => {
    const student = await getStudentRecord(pool, req.studentSession.studentId);
    const level = Number(String(req.body?.due_id || "").match(/^level-([1-5]00)$/)?.[1]);
    const reason = String(req.body?.reason || "");
    const message = String(req.body?.message || "").trim().slice(0, 1000);
    if (!student || !level || level > Number(student.current_level) || !["debited", "unavailable", "arrangement", "other"].includes(reason) || message.length < 10)
      return res.status(400).json({ error: "Choose a reason and explain what happened in a sentence or two." });
    const listed = (await pool.query("SELECT LOWER(status) AS s FROM student_level_dues WHERE UPPER(reg_no)=UPPER($1) AND due_level=$2", [student.reg_no || "", level])).rows[0];
    if (["paid", "verified"].includes(listed?.s) || (await dueEvidence(pool, student.id, level)) === "paid")
      return res.status(409).json({ error: "This due is already paid." });
    // An approval that ran out no longer blocks a new request
    await pool.query("UPDATE assistance_requests SET status='declined', officer_note='Approval expired' WHERE student_id=$1 AND due_level=$2 AND status='approved' AND expires_at <= NOW()", [String(student.id), level]);
    const added = await pool.query("INSERT INTO assistance_requests (student_id, due_level, reason, message) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id",
      [String(student.id), level, reason, message]);
    if (!added.rowCount) return res.status(409).json({ error: "You already have an open request for this due." });
    await audit(pool, "student", student.id, "assistance_requested", added.rows[0].id, { level, reason });
    res.status(201).json({ ok: true });
  }));

  app.get("/api/finance/assistance", requireFinanceAuth, safely(async (_req, res) => {
    const out = await pool.query(`SELECT a.*, (SELECT MAX(l.created_at) FROM audit_logs l WHERE l.target_type = 'assistance_request' AND l.target_id = a.id::text AND l.action IN ('assistance_approved','assistance_declined')) AS decided_at, s.full_name, s.matric_no, s.reg_no FROM assistance_requests a
      LEFT JOIN students s ON s.id::text = a.student_id ORDER BY (a.status='pending') DESC, a.id DESC LIMIT 200`);
    res.json({ requests: out.rows });
  }));

  app.post("/api/finance/assistance/:id", requireFinanceAuth, safely(async (req, res) => {
    const id = Number(req.params.id);
    const approve = req.body?.decision === "approve";
    const note = String(req.body?.note || "").trim().slice(0, 500);
    if (!Number.isInteger(id) || !["approve", "decline"].includes(req.body?.decision)) return res.status(400).json({ error: "Invalid request." });
    if (!approve && !note) return res.status(400).json({ error: "Add a note so the student knows why." });
    // Declining an approved request withdraws it
    const out = await pool.query(`UPDATE assistance_requests SET status=$2, officer=$3, officer_note=$4, expires_at=${approve ? "NOW() + INTERVAL '7 days'" : "NULL"}
      WHERE id=$1 AND status = ANY($5) RETURNING id`, [id, approve ? "approved" : "declined", req.financeSession.actor, note, approve ? ["pending"] : ["pending", "approved"]]);
    if (!out.rowCount) return res.status(409).json({ error: "This request has already been handled." });
    await audit(pool, "finance", req.financeSession.actor, approve ? "assistance_approved" : "assistance_declined", id, { note });
    res.json({ ok: true });
  }));
}
