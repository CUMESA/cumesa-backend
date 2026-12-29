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

const safe = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const SIGN = "Yours faithfully,\nCUMESA Finance Office\nMechanical Engineering Students’ Association, Covenant University";
const FOOT = "This is an automated message from the CUMESA Finance portal.";

// Paragraphs are separated by a blank line. A block of "Label: value" lines becomes a table.
export function layout(subject, text) {
  const link = process.env.APP_URL || "";
  const blocks = text.split("\n\n").map((block) => {
    const lines = block.split("\n");
    const code = block.match(/^Code: (\d{6})$/);
    if (code) return `<p style="margin:24px 0;padding:18px;text-align:center;background:#f4ecfa;border-radius:8px;font:700 32px/1 monospace;letter-spacing:8px;color:#6e2e96">${code[1]}</p>`;
    if (lines.every((l) => /^[A-Z][A-Za-z ]{2,24}: ./.test(l)))
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0;border-top:2px solid #6e2e96">${lines.map((l) => {
        const at = l.indexOf(": ");
        return `<tr><td style="padding:10px 12px 10px 0;border-bottom:1px solid #e6e0ec;color:#6b6475;width:38%;vertical-align:top">${safe(l.slice(0, at))}</td><td style="padding:10px 0;border-bottom:1px solid #e6e0ec;font-weight:600">${safe(l.slice(at + 2))}</td></tr>`;
      }).join("")}</table>`;
    return `<p style="margin:0 0 16px">${lines.map(safe).join("<br>")}</p>`;
  }).join("");
  const html = `<div style="background:#f5f3f7;padding:24px 12px;font-family:Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#17131c">
<table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;background:#ffffff;border-radius:10px;overflow:hidden">
<tr><td style="background:#250f34;padding:22px 28px;color:#ffffff">${link ? `<img src="${safe(link)}/cumesa-logo.png" width="44" height="44" alt="" style="vertical-align:middle;margin-right:12px;background:#fff;border-radius:50%">` : ""}<span style="font-size:18px;font-weight:700;vertical-align:middle">CUMESA Finance</span></td></tr>
<tr><td style="padding:30px 28px 8px"><h1 style="margin:0 0 20px;font:600 22px/1.3 Georgia,serif">${safe(subject)}</h1>${blocks}
${link ? `<p style="margin:26px 0"><a href="${safe(link)}" style="display:inline-block;background:#6e2e96;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:5px;font-weight:600">Open the portal</a></p>` : ""}
<p style="margin:24px 0">${SIGN.split("\n").map(safe).join("<br>")}</p></td></tr>
<tr><td style="padding:16px 28px;background:#faf8fc;color:#8a8393;font-size:12px">${FOOT}</td></tr></table></div>`;
  return { text: `${text}${link ? `\n\nOpen the portal: ${link}` : ""}\n\n${SIGN}\n\n${FOOT}`, html };
}

export async function sendMail(to, subject, body) {
  if (!ready() || !to) return false;
  try {
    const res = await fetch(process.env.MAIL_URL, {
      method: "POST",
      body: JSON.stringify({ secret: process.env.MAIL_SECRET, to, subject, ...layout(subject, body) }),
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
  claim_submitted: ["We have received your payment claim", "Thank you. Your payment claim has been received and is awaiting review by the Finance Team. You will be notified once a decision has been made."],
  claim_approved: ["Your payment has been confirmed", "We are pleased to inform you that your payment has been verified and your claim approved. No further action is required."],
  claim_approved_csv: ["Your payment has been confirmed", "We are pleased to inform you that your payment has been verified and your claim approved. No further action is required."],
  claim_rejected: ["Your payment claim could not be approved", "We were unable to approve your payment claim. Kindly review the reason below, then sign in to submit a corrected claim."],
  claim_approval_reversed: ["A payment approval has been reversed", "The approval previously given to your payment claim has been reversed. Kindly review the reason below, or contact the Financial Secretary."],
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
    const reason = ["claim_rejected", "claim_approval_reversed"].includes(row.action) && c.rejection_reason ? `\nReason: ${c.rejection_reason}` : "";
    const [subject, opening] = CLAIM[row.action];
    out.push([s?.email, subject, `Dear ${s?.full_name},\n\n${opening}\n\nAmount: ${amount}\nReference: ${c.payment_ref}${reason}`]);
    if (row.action === "claim_submitted") out.push([finance, "A new payment claim is awaiting your review", `Dear Financial Secretary,\n\nA new payment claim has been submitted and is awaiting your review.\n\nStudent: ${s?.full_name}\nAmount: ${amount}\nReference: ${c.payment_ref}`]);
  } else if (HELP.includes(row.action)) {
    const r = (await pool.query("SELECT student_id, due_level, officer_note FROM assistance_requests WHERE id::text = $1", [row.target_id])).rows[0];
    if (!r) return out;
    const s = await student(r.student_id);
    if (row.action === "assistance_requested") out.push([finance, "A new assistance request", `Dear Financial Secretary,\n\n${s?.full_name} has requested assistance with their ${r.due_level} Level dues.`]);
    else out.push([s?.email, "An update on your assistance request", `Dear ${s?.full_name},\n\nYour assistance request for ${r.due_level} Level dues has been ${row.action === "assistance_approved" ? "approved for seven days" : "declined"}.${r.officer_note ? `\n\nNote: ${r.officer_note}` : ""}`]);
  } else if (row.action === "account_created") {
    const s = await student(row.target_id);
    out.push([s?.email, "Welcome to CUMESA Finance", `Dear ${s?.full_name},\n\nYour account has been set up successfully. You may now sign in to view your course dues and submit payment claims.\n\nIf you did not set up this account, please contact the Financial Secretary immediately.`]);
  } else if (row.action === "login_email_changed") {
    const { from, to } = row.metadata || {};
    out.push([from, "This address has been removed from CUMESA Finance", `Hello,\n\nThis email address is no longer used by the CUMESA Finance portal. It has been replaced by ${to}.\n\nIf you did not expect this change, please contact the Finance Team immediately.`]);
    out.push([to, "This is now the CUMESA Finance email", "Hello,\n\nThis address is now the primary email for the CUMESA Finance portal. Alerts and reset codes will be sent here."]);
  } else if (!row.metadata?.quiet) {
    out.push([finance, "The Finance login details were changed", "Dear Financial Secretary,\n\nThe username or passcode for the Finance Portal has been changed.\n\nIf you did not make this change, please act immediately."]);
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
  return sendMail(to, "Your verification code", `Hello,\n\nUse the code below to set your new password. It expires in 15 minutes.\n\nCode: ${code}\n\nIf you did not request this code, you may safely ignore this email.`);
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
    sendMail(email, "Your password has been changed", "Hello,\n\nThe password for your CUMESA Finance account was recently changed.\n\nIf you did not make this change, please contact the Financial Secretary immediately.");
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
