import crypto from "crypto";
import { audit } from "./payments.js";
import { limitAttempts, hash, financeLogin, saveFinanceLogin } from "./security.js";

const ready = () => Boolean(process.env.MAIL_URL && process.env.MAIL_SECRET);
// There is exactly one finance email. FINANCE_EMAIL only fills it the first time.
export async function financeAddress(pool) {
  const exists = (await pool.query("SELECT to_regclass('public.app_settings') IS NOT NULL AS x")).rows[0].x;
  if (!exists) return process.env.FINANCE_EMAIL || "";
  if (process.env.FINANCE_EMAIL)
    await pool.query("INSERT INTO app_settings (key, value) VALUES ('finance_email', $1) ON CONFLICT (key) DO NOTHING", [process.env.FINANCE_EMAIL.trim().toLowerCase()]);
  return (await pool.query("SELECT value FROM app_settings WHERE key = 'finance_email'")).rows[0]?.value || "";
}

export async function sendMail(to, subject, text) {
  if (!ready() || !to) return false;
  const link = process.env.APP_URL ? `\n\n${process.env.APP_URL}` : "";
  try {
    const res = await fetch(process.env.MAIL_URL, {
      method: "POST",
      body: JSON.stringify({ secret: process.env.MAIL_SECRET, to, subject, text: `${text}${link}\n\nCUMESA Finance` }),
      signal: AbortSignal.timeout(15000),
    });
    if ((await res.text()).trim() !== "sent") throw new Error("the mail script refused it");
    return true;
  } catch (err) {
    console.error("Email not sent:", err.message);
    return false;
  }
}

// Emails are worked out from the audit log, so they only go out for changes that were really saved
const CLAIM = {
  claim_submitted: ["We received your payment claim", "is waiting for the Finance Team to review it."],
  claim_approved: ["Your payment is confirmed", "has been approved."],
  claim_approved_csv: ["Your payment is confirmed", "has been approved."],
  claim_rejected: ["Your payment claim was rejected", "was rejected."],
  claim_approval_reversed: ["A payment approval was reversed", "is no longer approved."],
};
const HELP = ["assistance_requested", "assistance_approved", "assistance_declined"];
const OTHER = ["account_created", "login_changed", "login_email_changed"];

async function compose(pool, row, finance) {
  const out = [];
  const student = async (id) => (await pool.query("SELECT s.full_name, a.email FROM students s LEFT JOIN student_accounts a ON a.student_id = s.id::text WHERE s.id::text = $1", [String(id)])).rows[0];
  if (CLAIM[row.action]) {
    const c = (await pool.query("SELECT student_id, amount_kobo, payment_ref, rejection_reason FROM payment_claims WHERE id::text = $1", [row.target_id])).rows[0];
    if (!c) return out;
    const s = await student(c.student_id);
    const amount = `NGN ${(Number(c.amount_kobo) / 100).toLocaleString("en-NG")}`;
    const [subject, ending] = CLAIM[row.action];
    const reason = ["claim_rejected", "claim_approval_reversed"].includes(row.action) && c.rejection_reason ? `\nReason: ${c.rejection_reason}` : "";
    out.push([s?.email, subject, `Hello ${s?.full_name},\n\nYour claim for ${amount} (reference ${c.payment_ref}) ${ending}${reason}`]);
    if (row.action === "claim_submitted") out.push([finance, "New payment claim to review", `${s?.full_name} submitted a claim for ${amount}, reference ${c.payment_ref}.`]);
  } else if (HELP.includes(row.action)) {
    const r = (await pool.query("SELECT student_id, due_level, officer_note FROM assistance_requests WHERE id::text = $1", [row.target_id])).rows[0];
    if (!r) return out;
    const s = await student(r.student_id);
    if (row.action === "assistance_requested") out.push([finance, "New assistance request", `${s?.full_name} needs help with their ${r.due_level} Level dues.`]);
    else out.push([s?.email, "Your assistance request", `Hello ${s?.full_name},\n\nYour request for ${r.due_level} Level dues was ${row.action === "assistance_approved" ? "approved for 7 days" : "declined"}.${r.officer_note ? `\nNote: ${r.officer_note}` : ""}`]);
  } else if (row.action === "account_created") {
    const s = await student(row.target_id);
    out.push([s?.email, "Your CUMESA Finance password is set", `Hello ${s?.full_name},\n\nA password was created for your account. If this wasn't you, tell the Finance Team.`]);
  } else {
    if (row.action === "login_email_changed") {
      const { from, to } = row.metadata || {};
      out.push([from, "This email has been removed from CUMESA Finance", `This address is no longer used by the finance portal. It was replaced by ${to}. If you didn't expect this, contact the Finance Team immediately.`]);
      out.push([to, "This is now the CUMESA Finance email", "This address is now the primary email for the finance portal. Alerts and reset codes will come here."]);
    } else if (!row.metadata?.quiet) {
      out.push([finance, "The finance login was changed", "The finance username or passcode was changed. If this wasn't you, act immediately."]);
    }
  }
  return out;
}

async function flush(pool, envUser, envPasscode) {
  const due = await pool.query(`SELECT id, action, target_id, metadata FROM audit_logs a WHERE action = ANY($1) AND created_at > NOW() - INTERVAL '1 hour'
    AND NOT EXISTS (SELECT 1 FROM mail_log m WHERE m.audit_id = a.id) ORDER BY id LIMIT 100`, [[...Object.keys(CLAIM), ...HELP, ...OTHER]]);
  if (!due.rowCount) return;
  const finance = await financeAddress(pool);
  for (const row of due.rows) {
    // Marking first means two requests can never send the same email
    if (!(await pool.query("INSERT INTO mail_log (audit_id) VALUES ($1) ON CONFLICT DO NOTHING", [row.id])).rowCount) continue;
    for (const [to, subject, text] of await compose(pool, row, finance)) await sendMail(to, subject, text);
  }
}

const sends = new Map();
export async function sendCode(pool, key, ip, to) {
  const recent = (sends.get(ip) || []).filter((t) => t > Date.now() - 3600000);
  if (recent.length >= 150) return false;
  const code = String(crypto.randomInt(100000, 1000000));
  // One code every two minutes per account
  const saved = await pool.query(`INSERT INTO password_resets (key, code_hash) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET code_hash = $2, attempts = 0, created_at = NOW()
    WHERE password_resets.created_at < NOW() - INTERVAL '2 minutes' RETURNING key`, [key, hash(code)]);
  if (!saved.rowCount) return true;
  sends.set(ip, [...recent, Date.now()]);
  return sendMail(to, "Your CUMESA reset code", `Your code is ${code}. It lasts 15 minutes. If you didn't ask for it, ignore this email.`);
}

// Five guesses per code, then it is useless
export async function useCode(pool, key, code) {
  const row = (await pool.query("UPDATE password_resets SET attempts = attempts + 1 WHERE key = $1 AND attempts < 5 AND created_at > NOW() - INTERVAL '15 minutes' RETURNING code_hash", [key])).rows[0];
  if (!row || hash(String(code || "").trim(), row.code_hash.split("$")[1]) !== row.code_hash) return false;
  await pool.query("DELETE FROM password_resets WHERE key = $1", [key]);
  return true;
}

export function registerMail(app, { pool, requireStudentAuth, issueSession, envUser, envPasscode }) {
  app.use((req, res, next) => {
    res.on("finish", () => {
      if (ready() && req.method === "POST" && res.statusCode < 400) flush(pool, envUser, envPasscode).catch((err) => console.error("Email queue:", err.message));
    });
    next();
  });
  const safely = (handler) => async (req, res) => {
    if (!ready()) return res.status(503).json({ error: "Email isn’t set up yet. Ask the Finance Team for help." });
    try {
      await handler(req, res);
    } catch (err) {
      console.error("Reset error:", err.message);
      res.status(500).json({ error: "Something went wrong. Please try again." });
    }
  };
  const badCode = "That code is wrong or has expired.";

  app.post("/api/account/forgot", requireStudentAuth, safely(async (req, res) => {
    const id = String(req.studentSession.studentId);
    const email = (await pool.query("SELECT email FROM student_accounts WHERE student_id = $1", [id])).rows[0]?.email;
    if (!email || !(await sendCode(pool, `student:${id}`, req.ip, email))) return res.status(503).json({ error: "We couldn’t send a code. Try again later." });
    res.json({ sentTo: email.replace(/^(.).*(@.*)$/, "$1•••$2") });
  }));

  app.post("/api/account/reset", requireStudentAuth, limitAttempts, safely(async (req, res) => {
    const id = String(req.studentSession.studentId);
    const password = String(req.body?.password || "");
    if (password.length < 8) return res.status(400).json({ error: "Use at least 8 characters." });
    if (!(await useCode(pool, `student:${id}`, req.body?.code))) return res.status(403).json({ error: badCode });
    const email = (await pool.query("UPDATE student_accounts SET password_hash = $2 WHERE student_id = $1 RETURNING email", [id, hash(password)])).rows[0]?.email;
    await audit(pool, "student", id, "account_password_reset", id);
    sendMail(email, "Your password was changed", "Your CUMESA Finance password was just changed. If this wasn't you, tell the Finance Team.");
    issueSession(req, res, id, crypto.createHash("sha256").update((await pool.query("SELECT password_hash FROM student_accounts WHERE student_id=$1", [id])).rows[0].password_hash).digest("hex").slice(0, 16));
    res.json({ ok: true });
  }));

  app.post("/api/finance/auth/forgot", safely(async (req, res) => {
    const to = await financeAddress(pool);
    if (!to || !(await sendCode(pool, "finance", req.ip, to))) return res.status(503).json({ error: "No code could be sent. Check the finance email setup." });
    res.json({ ok: true });
  }));

  app.post("/api/finance/auth/reset", limitAttempts, safely(async (req, res) => {
    const passcode = String(req.body?.passcode || "");
    if (passcode.length < 10) return res.status(400).json({ error: "Use at least 10 characters." });
    if (!(await useCode(pool, "finance", req.body?.code))) return res.status(403).json({ error: badCode });
    const login = await financeLogin(pool, envUser, envPasscode);
    await saveFinanceLogin(pool, login.id, login.username, passcode);
    await audit(pool, "finance", login.username, "login_changed", login.username);
    res.json({ ok: true });
  }));
}
