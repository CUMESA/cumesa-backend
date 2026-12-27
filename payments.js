import crypto from "crypto";
import express from "express";

const has = async (db, t) => (await db.query("SELECT to_regclass($1) IS NOT NULL AS x", [`public.${t}`])).rows[0].x;

export async function audit(db, actorType, actor, action, entityId, details = {}) {
  if (await has(db, "audit_logs"))
    await db.query("INSERT INTO audit_logs (actor_type, actor_id, action, target_type, target_id, metadata) VALUES ($1,$2,$3,$4,$5,$6)",
      [actorType, String(actor), action, action.startsWith("payment_") ? "payment" : action.startsWith("assistance_") ? "assistance_request" : action.startsWith("login_") ? "finance_login" : action.startsWith("account_") ? "student_account" : action.startsWith("roster_") ? "student" : action.startsWith("budget_") ? "budget" : "payment_claim", String(entityId), details]);
}

// Serialises every write for one student's due until the transaction ends
export const lockDue = (db, studentId, level) =>
  db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${studentId}:${level}`]);

// What claims and online payments prove about a due: "paid", "pending" or null
export async function dueEvidence(db, studentId, level) {
  const claims = (await has(db, "payment_claims"))
    ? (await db.query((await has(db, "student_dues"))
        // due_id may be a student_dues ID, so the level comes from that row
        ? "SELECT LOWER(c.status) AS s FROM payment_claims c LEFT JOIN student_dues d ON d.id::text=c.due_id::text WHERE c.student_id::text=$1 AND (c.due_id::text=$2 OR d.level=$3::int)"
        : "SELECT LOWER(status) AS s FROM payment_claims WHERE student_id::text=$1 AND due_id::text=$2 AND $3::int IS NOT NULL",
      [String(studentId), `level-${level}`, level])).rows
    : [];
  const online = (await has(db, "payments"))
    ? (await db.query("SELECT status AS s FROM payments WHERE student_id=$1 AND due_level=$2", [String(studentId), level])).rows
    : [];
  if (claims.some((r) => r.s === "verified") || online.some((r) => r.s === "success")) return "paid";
  if (claims.some((r) => r.s === "pending")) return "pending";
  return null;
}

// The student pays the fee only if configured. Rates: 1.5% + N100 (waived under N2,500), capped at N2,000.
export function chargeFor(amount, bearer) {
  if (bearer !== "student") return amount;
  let total = Math.ceil(amount / 0.985);
  if (total >= 250000) total = Math.ceil((amount + 10000) / 0.985);
  return Math.min(total, amount + 200000);
}

export function registerPayments(app, { pool, requireStudentAuth, requireFinanceAuth, getStudentRecord, updateStudentDueStatus }) {
  const key = process.env.PAYSTACK_SECRET_KEY || "";
  const hookSecret = process.env.PAYSTACK_WEBHOOK_SECRET || "";
  const bearer = process.env.PAYSTACK_FEE_BEARER || "";
  const appUrl = process.env.APP_URL || "";
  const base = (key.startsWith("sk_test_") && process.env.PAYSTACK_BASE_URL) || "https://api.paystack.co";
  // No defaults: payments stay off until everything is set, and live keys need an explicit switch
  const enabled = Boolean(key && appUrl && ["student", "cumesa"].includes(bearer) &&
    (key.startsWith("sk_test_") || process.env.PAYMENTS_ALLOW_LIVE === "true"));

  async function paystack(path, body) {
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.message || "Paystack request failed");
    return json.data;
  }

  async function transaction(fn) {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const out = await fn(db);
      await db.query("COMMIT");
      return out;
    } catch (err) {
      await db.query("ROLLBACK");
      throw err;
    } finally {
      db.release();
    }
  }

  // The only place an online payment changes state. Always asks Paystack; safe to repeat.
  async function settle(reference) {
    const found = (await pool.query("SELECT * FROM payments WHERE reference=$1", [reference])).rows[0];
    if (!found || ["success", "duplicate"].includes(found.status)) return found;
    const data = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`);
    return transaction(async (db) => {
      await lockDue(db, found.student_id, found.due_level);
      const p = (await db.query("SELECT * FROM payments WHERE id=$1 FOR UPDATE", [found.id])).rows[0];
      if (["success", "duplicate"].includes(p.status)) return p;
      let next = p.status;
      if (data.status === "success") {
        if (data.reference !== p.reference || data.currency !== "NGN" || Number(data.amount) !== Number(p.charge_kobo)) next = "mismatch";
        else next = (await dueEvidence(db, p.student_id, p.due_level)) === "paid" ? "duplicate" : "success";
      } else if (["failed", "reversed"].includes(data.status)) next = "failed";
      if (next === p.status) return p;
      await db.query("UPDATE payments SET status=$2, channel=$3, updated_at=NOW() WHERE id=$1", [p.id, next, data.channel || null]);
      if (next === "success") await updateStudentDueStatus(db, p.student_id, `level-${p.due_level}`, "paid");
      await audit(db, "system", "paystack", `payment_${next}`, p.reference, { amount: data.amount });
      return { ...p, status: next };
    });
  }

  const guard = (handler) => async (req, res) => {
    if (!enabled) return res.status(503).json({ error: "Online payment is not set up yet." });
    try {
      await handler(req, res);
    } catch (err) {
      console.error("Payment error:", err.message);
      res.status(500).json({ error: "We couldn’t complete that. Don’t pay again if you were debited." });
    }
  };

  // Must be registered before express.json(): the signature covers the raw bytes
  app.post("/api/webhooks/paystack", express.raw({ type: "*/*" }), guard(async (req, res) => {
    const hmac = (secret, ...parts) => parts.reduce((h, x) => h.update(x), crypto.createHmac("sha512", secret)).digest("hex");
    const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
    const header = req.get("paystack-signature");
    let ok = false;
    if (header && hookSecret) {
      const parts = header.split(",").map((x) => x.trim());
      const t = parts.find((x) => x.startsWith("t="))?.slice(2);
      ok = Math.abs(Date.now() / 1000 - Number(t)) <= 300 &&
        parts.some((x) => x.startsWith("v1=") && same(x.slice(x.indexOf(":") + 1), hmac(hookSecret, `${t}.`, req.body)));
    } else ok = same(req.get("x-paystack-signature") || "", hmac(key, req.body));
    if (!ok) return res.sendStatus(401);
    const event = JSON.parse(req.body);
    if (event.event === "charge.success") await settle(event.data.reference);
    res.sendStatus(200);
  }));

  app.post("/api/payments", requireStudentAuth, express.json(), guard(async (req, res) => {
    const student = await getStudentRecord(pool, req.studentSession.studentId);
    const level = Number(String(req.body?.due_id || "").match(/^level-([1-5]00)$/)?.[1]);
    const email = String(req.body?.email || "").trim();
    if (!student || !level || !/^\S+@\S+\.\S+$/.test(email))
      return res.status(400).json({ error: "A due and a valid email are required." });
    const due = (await pool.query("SELECT amount_ngn FROM student_amounts WHERE student_id=$1 AND due_level=$2", [student.id, level])).rows[0];
    if (!due) return res.status(403).json({ error: "That due isn’t available to you." });

    const open = (await pool.query("SELECT * FROM payments WHERE student_id=$1 AND due_level=$2 AND status='pending'", [String(student.id), level])).rows[0];
    // Paid dues and unexplained money are checked before any checkout is reused
    if ((await dueEvidence(pool, student.id, level)) === "paid") return res.status(409).json({ error: "This due is already paid." });
    const odd = await pool.query("SELECT 1 FROM payments WHERE student_id=$1 AND due_level=$2 AND status='mismatch'", [String(student.id), level]);
    if (odd.rowCount) return res.status(409).json({ error: "A payment for this due needs Finance Team review. Please don’t pay again." });
    if (open && !open.authorization_url) {
      // Another request is still creating it; nobody can have paid a checkout with no link
      if (Date.now() - new Date(open.created_at) < 60000) return res.status(409).json({ error: "Your checkout is being prepared. Try again in a moment." });
      await pool.query("UPDATE payments SET status='failed' WHERE id=$1 AND status='pending'", [open.id]);
    } else if (open) {
      const checked = await settle(open.reference);
      if (["success", "duplicate", "mismatch"].includes(checked.status)) return res.status(409).json({ error: "A payment for this due has already been received." });
      if (checked.status === "pending") {
        const fresh = Date.now() - new Date(open.created_at) < 30 * 60000;
        if (fresh)
          return res.json({ reference: open.reference, authorization_url: open.authorization_url });
        await pool.query("UPDATE payments SET status='abandoned' WHERE id=$1 AND status='pending'", [open.id]);
      }
    }
    const reference = `CUM-${crypto.randomBytes(10).toString("hex")}`;
    const amount = Math.round(Number(due.amount_ngn) * 100);
    const charge = chargeFor(amount, bearer);
    const blocked = await transaction(async (db) => {
      await lockDue(db, student.id, level);
      const state = await dueEvidence(db, student.id, level);
      const listed = (await db.query("SELECT LOWER(status) AS s FROM student_level_dues WHERE UPPER(reg_no)=UPPER($1) AND due_level=$2", [student.reg_no || "", level])).rows[0];
      if (state === "paid" || ["paid", "verified"].includes(listed?.s)) return "This due is already paid.";
      if (state === "pending") return "A payment claim for this due is under review.";
      const added = await db.query("INSERT INTO payments (reference, student_id, due_level, amount_kobo, charge_kobo, fee_bearer) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
        [reference, String(student.id), level, amount, charge, bearer]);
      if (!added.rowCount) return "A payment for this due is already being started.";
      await audit(db, "student", student.id, "payment_started", reference, { level, charge });
    });
    if (blocked) return res.status(409).json({ error: blocked });
    try {
      const data = await paystack("/transaction/initialize", { email, amount: charge, currency: "NGN", reference, callback_url: `${appUrl}/?payment=${reference}` });
      await pool.query("UPDATE payments SET authorization_url=$2 WHERE reference=$1", [reference, data.authorization_url]);
      res.status(201).json({ reference, authorization_url: data.authorization_url, amount_kobo: amount, charge_kobo: charge });
    } catch (err) {
      await pool.query("UPDATE payments SET status='failed' WHERE reference=$1", [reference]);
      throw err;
    }
  }));

  app.get("/api/payments/:reference", requireStudentAuth, guard(async (req, res) => {
    const own = await pool.query("SELECT 1 FROM payments WHERE reference=$1 AND student_id=$2", [req.params.reference, String(req.studentSession.studentId)]);
    if (!own.rowCount) return res.status(404).json({ error: "Payment not found." });
    const p = await settle(req.params.reference);
    res.json({ reference: p.reference, status: p.status });
  }));

  app.get("/api/finance/payments", requireFinanceAuth, guard(async (_req, res) => {
    const out = await pool.query(`SELECT p.reference, p.due_level, p.amount_kobo, p.charge_kobo, p.status, p.channel, p.created_at, s.full_name, s.matric_no, s.reg_no
      FROM payments p LEFT JOIN students s ON s.id::text = p.student_id ORDER BY p.created_at DESC LIMIT 500`);
    res.json({ payments: out.rows });
  }));
}
