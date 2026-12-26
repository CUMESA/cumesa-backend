import crypto from "crypto";
import { audit } from "./payments.js";
import { sendMail } from "./mail.js";
import { limitAttempts, hash, same } from "./security.js";

export const passwordStamp = async (pool, studentId) => {
  const row = (await pool.query("SELECT password_hash FROM student_accounts WHERE student_id=$1", [String(studentId)])).rows[0];
  return row ? crypto.createHash("sha256").update(row.password_hash).digest("hex").slice(0, 16) : null;
};

// Reg and matric numbers only get a student this far; everything else also needs the password
export function registerAccounts(app, { pool, requireStudentAuth, requireFinanceAuth, issueSession }) {
  const safely = (handler) => async (req, res) => {
    try {
      await handler(req, res, String(req.studentSession?.studentId || ""));
    } catch (err) {
      console.error("Account error:", err.message);
      if (err.code === "23505") return res.status(409).json({ error: "That email or account is already registered." });
      res.status(500).json({ error: "Something went wrong. Please try again." });
    }
  };
  const account = async (id) => (await pool.query("SELECT password_hash FROM student_accounts WHERE student_id=$1", [id])).rows[0];
  const unlock = async (req, res, id) => {
    issueSession(req, res, id, await passwordStamp(pool, id));
    res.json({ ok: true });
  };

  app.get("/api/account", requireStudentAuth, safely(async (_req, res, id) => res.json({ hasAccount: Boolean(await account(id)) })));

  app.post("/api/account", requireStudentAuth, limitAttempts, safely(async (req, res, id) => {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const found = await account(id);
    if (found) {
      if (!same(hash(password, found.password_hash.split("$")[1]), found.password_hash))
        return res.status(403).json({ error: "Wrong password. If you’ve forgotten it, ask the Finance Team to reset it." });
      return unlock(req, res, id);
    }
    if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 8)
      return res.status(400).json({ error: "Enter a valid email and a password of at least 8 characters." });
    await pool.query("INSERT INTO student_accounts (student_id, email, password_hash) VALUES ($1,$2,$3)", [id, email, hash(password)]);
    await audit(pool, "student", id, "account_created", id);
    await unlock(req, res, id);
  }));

  // Needs the current password; other devices are signed out
  app.post("/api/account/password", requireStudentAuth, limitAttempts, safely(async (req, res, id) => {
    const found = await account(id);
    const current = String(req.body?.current || "");
    const password = String(req.body?.password || "");
    if (!found || !same(hash(current, found.password_hash.split("$")[1]), found.password_hash))
      return res.status(403).json({ error: "Your current password is wrong." });
    if (password.length < 8) return res.status(400).json({ error: "Use at least 8 characters." });
    const email = (await pool.query("UPDATE student_accounts SET password_hash=$2 WHERE student_id=$1 RETURNING email", [id, hash(password)])).rows[0].email;
    await audit(pool, "student", id, "account_password_changed", id);
    sendMail(email, "Your password was changed", "Your CUMESA Finance password was just changed. If this wasn't you, tell the Finance Team.");
    await unlock(req, res, id);
  }));

  app.post("/api/finance/students/reset", requireFinanceAuth, safely(async (req, res) => {
    const gone = await pool.query("DELETE FROM student_accounts WHERE student_id IN (SELECT id::text FROM students WHERE UPPER(reg_no)=UPPER($1)) RETURNING student_id, email",
      [String(req.body?.reg_no || "").trim()]);
    if (!gone.rowCount) return res.status(404).json({ error: "No password is set for that registration number." });
    await audit(pool, "finance", req.financeSession.actor, "account_reset", gone.rows[0].student_id);
    sendMail(gone.rows[0].email, "Your password was reset", "The Finance Team reset your password. Create a new one at your next sign-in.");
    res.json({ ok: true });
  }));
}
