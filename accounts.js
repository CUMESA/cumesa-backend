import crypto from "crypto";
import { audit } from "./payments.js";
import { sendMail } from "./mail.js";
import { limitAttempts, hash, same } from "./security.js";

export const passwordStamp = async (pool, studentId) => {
  const row = (await pool.query("SELECT password_hash FROM student_accounts WHERE student_id=$1", [String(studentId)])).rows[0];
  return row ? crypto.createHash("sha256").update(row.password_hash).digest("hex").slice(0, 16) : null;
};

// Codes are stored keyed to the server secret, so a copy of the database alone can't reveal them
const codeHash = (code) => crypto.createHmac("sha256", process.env.SESSION_SECRET || "dev").update(String(code).toUpperCase().replace(/[^A-Z0-9]/g, "")).digest("hex");
const newCode = () => Array.from({ length: 8 }, () => "23456789ABCDEFGHJKMNPQRSTUVWXYZ"[crypto.randomInt(31)]).join("").replace(/^(.{4})/, "$1-");

// Gives each listed student a fresh code, replacing any unused one
async function issueCodes(pool, students) {
  const rows = students.map((s) => ({ ...s, code: newCode() }));
  await pool.query(`INSERT INTO activation_codes (student_id, code_hash) SELECT * FROM unnest($1::text[], $2::text[])
    ON CONFLICT (student_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, created_at = NOW()`, [rows.map((r) => String(r.id)), rows.map((r) => codeHash(r.code))]);
  return rows.map(({ id, ...r }) => r);
}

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
    const issued = (await pool.query("SELECT code_hash FROM activation_codes WHERE student_id=$1", [id])).rows[0];
    if (!issued || !same(codeHash(req.body?.code || ""), issued.code_hash))
      return res.status(403).json({ error: "That activation code isn’t right. Ask your course rep or the Finance Team for yours." });
    await pool.query("INSERT INTO student_accounts (student_id, email, password_hash) VALUES ($1,$2,$3)", [id, email, hash(password)]);
    await pool.query("DELETE FROM activation_codes WHERE student_id=$1", [id]);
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
    sendMail(email, "Your password has been changed", "Hello,\n\nThe password for your CUMESA Finance account was recently changed.\n\nIf you did not make this change, please contact the Financial Secretary immediately.");
    await unlock(req, res, id);
  }));

  app.post("/api/finance/codes", requireFinanceAuth, safely(async (req, res) => {
    const level = Number(req.body?.level) || 0;
    const reg = String(req.body?.reg_no || "").trim();
    const students = (await pool.query(`SELECT id, reg_no, matric_no, full_name, current_level FROM students s
      WHERE (current_level = $1 OR UPPER(reg_no) = UPPER($2)) AND NOT EXISTS (SELECT 1 FROM student_accounts a WHERE a.student_id = s.id::text) ORDER BY full_name`, [level, reg])).rows;
    if (!students.length) return res.status(404).json({ error: "No students without an account match that." });
    const codes = await issueCodes(pool, students);
    await audit(pool, "finance", req.financeSession.actor, "account_codes_issued", reg || `level-${level}`, { count: codes.length });
    res.json({ codes });
  }));

  app.post("/api/finance/students/reset", requireFinanceAuth, safely(async (req, res) => {
    const gone = await pool.query("DELETE FROM student_accounts WHERE student_id IN (SELECT id::text FROM students WHERE UPPER(reg_no)=UPPER($1)) RETURNING student_id, email",
      [String(req.body?.reg_no || "").trim()]);
    if (!gone.rowCount) return res.status(404).json({ error: "No password is set for that registration number." });
    await audit(pool, "finance", req.financeSession.actor, "account_reset", gone.rows[0].student_id);
    sendMail(gone.rows[0].email, "Your password has been reset", "Hello,\n\nThe Finance Team has reset your password. You will need your new activation code to create another one at your next sign-in.");
    const [fresh] = await issueCodes(pool, [{ id: gone.rows[0].student_id }]);
    res.json({ ok: true, code: fresh.code });
  }));
}
