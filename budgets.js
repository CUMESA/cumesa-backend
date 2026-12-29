import crypto from "crypto";
import { audit } from "./payments.js";
import { limitAttempts, hash, same } from "./security.js";
import { registerMoney } from "./budget-money.js";
import { sendMail, sendCode, useCode, financeAddress } from "./mail.js";

const POSITIONS = ["President", "Welfare Secretary", "Social Media Director", "Academic Secretary", "PRO", "Sports Secretary"];
const stampOf = (h) => crypto.createHash("sha256").update(h).digest("hex").slice(0, 16);
const money = (kobo) => `NGN ${(Number(kobo) / 100).toLocaleString("en-NG")}`;

export function registerBudgets(app, { pool, requireFinanceAuth, session }) {
  const refuse = (message, code = 409) => Object.assign(new Error(message), { code_: code });
  const safely = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (!err.code_) console.error("Budget error:", err.message);
      res.status(err.code_ || (err.code === "23505" ? 409 : 500)).json({ error: err.code_ ? err.message : err.code === "23505" ? "That email is already in use." : "Something went wrong. Please try again." });
    }
  };

  // Who is asking: an executive or the President (own cookie), otherwise the Financial Secretary
  const signedIn = async (req, res, next) => {
    try {
      const s = session.read(req);
      if (s) {
        const a = (await pool.query("SELECT * FROM budget_accounts WHERE id = $1 AND active", [s.id])).rows[0];
        if (a?.password_hash && stampOf(a.password_hash) === s.v) {
          req.who = { role: a.position === "President" ? "president" : "exec", position: a.position, name: a.name, email: a.email };
          session.start(req, res, { id: a.id, v: s.v });
          return next();
        }
      }
      return requireFinanceAuth(req, res, () => {
        req.who = { role: "fin", position: "Financial Secretary", name: req.financeSession.actor };
        next();
      });
    } catch (err) {
      console.error("Budget sign-in check:", err.message);
      res.status(500).json({ error: "Couldn’t check your session." });
    }
  };
  const finOnly = (req) => { if (req.who.role !== "fin") throw refuse("Only the Financial Secretary can do that.", 403); };
  const account = async (position) => (await pool.query("SELECT * FROM budget_accounts WHERE position = $1 AND active", [position])).rows[0];
  const record = (db, b, who, action, note) => db.query("INSERT INTO budget_events (budget_id, version, role, actor, action, note, snapshot) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [b.id, b.version, who.role, `${who.name} (${who.position})`, action, note || null,
      ["submitted", "revised"].includes(action) ? JSON.stringify({ activity: b.activity, justification: b.justification, items: b.items, total_kobo: b.total_kobo }) : null]);

  registerMoney(app, { pool, signedIn, safely, refuse, account });
  app.get("/api/budgets/me", signedIn, (req, res) => res.json(req.who));

  app.get("/api/budgets", signedIn, safely(async (req, res) => {
    const own = req.who.role === "exec";
    const budgets = (await pool.query(`SELECT *, event_date::text AS event_date, form_date::text AS form_date FROM budgets ${own ? "WHERE position = $1" : ""} ORDER BY updated_at DESC`, own ? [req.who.position] : [])).rows;
    const events = (await pool.query("SELECT budget_id, version, role, actor, action, note, created_at FROM budget_events WHERE budget_id = ANY($1) ORDER BY id", [budgets.map((b) => b.id)])).rows;
    const ids = [budgets.map((b) => b.id)];
    const releases = (await pool.query("SELECT *, released_on::text AS released_on FROM budget_releases WHERE budget_id = ANY($1) ORDER BY id", ids)).rows;
    const expenses = (await pool.query("SELECT *, spent_on::text AS spent_on FROM budget_expenses WHERE budget_id = ANY($1) ORDER BY id", ids)).rows;
    const of = (list, b) => list.filter((x) => x.budget_id === b.id);
    res.json({ budgets: budgets.map((b) => ({ ...b, events: of(events, b), releases: of(releases, b), expenses: of(expenses, b) })) });
  }));

  // New budget, or a new version of one (which cancels earlier approvals)
  app.post("/api/budgets", signedIn, safely(async (req, res) => {
    if (req.who.role !== "exec") throw refuse("Only executives submit budgets.", 403);
    const { id, activity, justification, event_date: date } = req.body || {};
    const items = (Array.isArray(req.body?.items) ? req.body.items : []).slice(0, 50).map((i) => ({ description: String(i.description || "").trim(), quantity: Number(i.quantity), unit_cost: Number(i.unit_cost) }));
    if (!String(activity || "").trim() || !String(justification || "").trim() || !/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !items.length || items.some((i) => !i.description || !(i.quantity > 0) || !(i.unit_cost >= 0)))
      throw refuse("Fill in every field, with at least one complete item.", 400);
    const total = items.reduce((t, i) => t + Math.round(i.quantity * i.unit_cost * 100), 0);
    const values = [String(activity).trim().slice(0, 150), String(justification).trim().slice(0, 2000), date, JSON.stringify(items), total];
    const b = id
      ? (await pool.query(`UPDATE budgets SET activity=$1, justification=$2, event_date=$3, items=$4, total_kobo=$5, version=version+1, status='submitted', updated_at=NOW()
          WHERE id=$6 AND position=$7 AND status <> 'rejected' AND NOT EXISTS (SELECT 1 FROM budget_releases r WHERE r.budget_id = budgets.id) RETURNING *`, [...values, Number(id), req.who.position])).rows[0]
      : (await pool.query("INSERT INTO budgets (activity, justification, event_date, items, total_kobo, position) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *", [...values, req.who.position])).rows[0];
    if (!b) throw refuse("That budget can’t be edited.");
    const action = id ? "revised" : "submitted";
    await record(pool, b, req.who, action);
    await audit(pool, "finance", req.who.name, `budget_${action}`, b.id, { activity: b.activity, position: b.position, total: money(total) });
    const details = `Department: ${b.position}\nActivity: ${b.activity}\nTotal: ${money(total)}`;
    sendMail(req.who.email, `Your budget has been ${action}`, `Dear ${req.who.name},\n\nYour budget has been ${action} and is now awaiting approval by the Financial Secretary and the President.\n\n${details}`);
    const ask = `A budget has been ${action} and requires your approval.\n\n${details}`;
    sendMail(await financeAddress(pool), "A budget is awaiting your approval", `Dear Financial Secretary,\n\n${ask}`);
    sendMail((await account("President"))?.email, "A budget is awaiting your approval", `Dear President,\n\n${ask}`);
    res.json({ ok: true, id: b.id });
  }));

  app.post("/api/budgets/:id/decision", signedIn, safely(async (req, res) => {
    const decision = req.body?.decision;
    const note = String(req.body?.note || "").trim().slice(0, 1000);
    if (!["fin", "president"].includes(req.who.role)) throw refuse("Only the Financial Secretary or President can decide.", 403);
    if (!["approved", "returned", "rejected"].includes(decision)) throw refuse("Unknown decision.", 400);
    if (decision !== "approved" && !note) throw refuse("Give a reason.", 400);
    const db = await pool.connect();
    let b;
    try {
      await db.query("BEGIN");
      b = (await db.query("SELECT * FROM budgets WHERE id = $1 FOR UPDATE", [Number(req.params.id)])).rows[0];
      // The version check stops approval of something edited while it was being read
      if (!b || b.version !== Number(req.body?.version)) throw refuse("This budget changed. Reopen it and review again.");
      if (!["submitted", ...(decision === "approved" ? [] : ["approved"])].includes(b.status)) throw refuse("This budget isn’t waiting for a decision.");
      if ((await db.query("SELECT 1 FROM budget_releases WHERE budget_id=$1", [b.id])).rowCount) throw refuse("Money has been received, so approvals can’t change now.");
      const given = (await db.query("SELECT role FROM budget_events WHERE budget_id=$1 AND version=$2 AND action='approved'", [b.id, b.version])).rows.map((r) => r.role);
      if (decision === "approved" && given.includes(req.who.role)) throw refuse("You’ve already approved this.");
      await record(db, b, req.who, decision, note);
      b.status = decision !== "approved" ? decision : given.length ? "approved" : "submitted";
      await db.query("UPDATE budgets SET status=$2, updated_at=NOW() WHERE id=$1", [b.id, b.status]);
      await audit(db, "finance", req.who.name, `budget_${decision}`, b.id, { activity: b.activity, position: b.position, total: money(b.total_kobo) });
      await db.query("COMMIT");
    } catch (err) {
      await db.query("ROLLBACK");
      throw err;
    } finally {
      db.release();
    }
    const owner = await account(b.position);
    if (b.status !== "submitted")
      sendMail(owner?.email, `Your budget has been ${b.status === "returned" ? "returned for revision" : b.status}`,
        `Dear ${owner?.name},\n\n${b.status === "approved" ? "We are pleased to inform you that your budget has been approved by both the Financial Secretary and the President." : b.status === "returned" ? "Your budget has been returned for revision. Kindly make the necessary changes and submit it again." : "We regret to inform you that your budget has not been approved."}\n\nActivity: ${b.activity}\nTotal: ${money(b.total_kobo)}${b.status === "approved" ? "" : `\nReason: ${note}`}`);
    if (req.who.role === "president" || (await account("President"))) {
      if (req.who.role === "president") sendMail(req.who.email, "A decision was recorded in your name", `Dear ${req.who.name},\n\nA decision on a budget has been recorded under your account.\n\nActivity: ${b.activity}\nDecision: ${decision}\n\nIf you did not make this decision, please inform the Financial Secretary immediately.`);
    }
    res.json({ ok: true, status: b.status });
  }));

  app.get("/api/budgets/accounts", signedIn, safely(async (req, res) => {
    finOnly(req);
    const rows = (await pool.query("SELECT position, name, email, active, password_hash IS NOT NULL AS ready FROM budget_accounts")).rows;
    res.json({ accounts: POSITIONS.map((position) => rows.find((r) => r.position === position) || { position }) });
  }));

  // Saving a new email clears the password, so only the new holder can set one
  app.post("/api/budgets/accounts", signedIn, safely(async (req, res) => {
    finOnly(req);
    const { position, active } = req.body || {};
    const name = String(req.body?.name || "").trim().slice(0, 80);
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!POSITIONS.includes(position) || !name || !/^\S+@\S+\.\S+$/.test(email)) throw refuse("Enter a name and a valid email.", 400);
    const reset = req.body?.reset === true;
    const old = (await pool.query("SELECT email FROM budget_accounts WHERE position=$1", [position])).rows[0];
    await pool.query(`INSERT INTO budget_accounts (position, name, email, active) VALUES ($1,$2,$3,$4)
      ON CONFLICT (position) DO UPDATE SET name=$2, email=$3, active=$4, password_hash = CASE WHEN budget_accounts.email <> $3 OR $5 THEN NULL ELSE budget_accounts.password_hash END`,
      [position, name, email, active !== false, reset]);
    await audit(pool, "finance", req.who.name, "budget_account_saved", position, { name, active: active !== false });
    if (old && (old.email !== email || reset)) sendMail(old.email, "Your budget account access has changed", `Hello,\n\nThe ${position} budget account has been reset or reassigned.\n\nIf you did not expect this, please contact the Financial Secretary.`);
    if (!old || old.email !== email || reset) sendMail(email, "Your CUMESA budget account is ready", `Dear ${name},\n\nYou have been granted access to the CUMESA budget portal. To begin, open the sign-in page, select “Executive? Set or reset your password” and follow the steps.\n\nPosition: ${position}\nEmail: ${email}`);
    res.json({ ok: true });
  }));

  app.post("/api/budgets/code", safely(async (req, res) => {
    const a = (await pool.query("SELECT id, email FROM budget_accounts WHERE email=$1 AND active", [String(req.body?.email || "").trim().toLowerCase()])).rows[0];
    if (a) await sendCode(pool, `exec:${a.id}`, req.ip, a.email);
    res.json({ ok: true });
  }));
  app.post("/api/budgets/password", limitAttempts, safely(async (req, res) => {
    const a = (await pool.query("SELECT id FROM budget_accounts WHERE email=$1 AND active", [String(req.body?.email || "").trim().toLowerCase()])).rows[0];
    const password = String(req.body?.password || "");
    if (password.length < 10) throw refuse("Use at least 10 characters.", 400);
    if (!a || !(await useCode(pool, `exec:${a.id}`, req.body?.code))) throw refuse("That code is wrong or has expired.", 403);
    await pool.query("UPDATE budget_accounts SET password_hash=$2 WHERE id=$1", [a.id, hash(password)]);
    res.json({ ok: true });
  }));
  app.post("/api/budgets/logout", (req, res) => { session.end(req, res); res.json({ ok: true }); });

  // Called by the shared sign-in route when the details aren't the Finance login
  return async (req, res) => {
    const a = (await pool.query("SELECT * FROM budget_accounts WHERE email=$1 AND active", [String(req.body?.username || "").trim().toLowerCase()])).rows[0];
    if (!a?.password_hash || !same(hash(String(req.body?.passcode || ""), a.password_hash.split("$")[1]), a.password_hash)) return false;
    session.start(req, res, { id: a.id, v: stampOf(a.password_hash) });
    res.json({ officer: { username: a.name }, budget: true });
    return true;
  };
}
