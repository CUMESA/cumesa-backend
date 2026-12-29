// Turns the existing audit log into plain English. Only names and references are shown, never secrets.
const TEXT = {
  claim_submitted: (d) => `submitted a claim for ${d.claim}`, claim_approved: (d) => `approved ${d.claim}`, claim_approved_csv: (d) => `approved ${d.claim} from a bank statement`,
  claim_rejected: (d) => `rejected ${d.claim}`, claim_approval_reversed: (d) => `reversed the approval of ${d.claim}`,
  account_created: () => "created their password", account_password_changed: () => "changed their password", account_password_reset: () => "reset their forgotten password",
  account_reset: (d) => `reset the password for ${d.who}`, account_codes_issued: (d) => `issued ${d.m.count} activation code(s) for ${d.id}`,
  login_changed: () => "changed the finance login", login_email_changed: () => "changed the finance email",
  roster_students_added: (d) => `added ${d.m.count} student(s)`, roster_level_changed: (d) => `moved ${d.m.name} from ${d.m.from} to ${d.m.to} Level (${d.m.reason})`,
  roster_add: (d) => `added a student: ${d.m.change}`, roster_level: (d) => `changed a level: ${d.m.change}`, roster_details: (d) => `updated details: ${d.m.change}`,
  roster_return: (d) => d.m.change, roster_left: (d) => `marked as left: ${d.m.change}`,
  roster_paid_removed: (d) => `removed a paid mark for ${d.who} (${d.m.reason})`, roster_paid_restored: (d) => `restored a paid mark for ${d.who} (${d.m.reason})`,
  roster_amount_changed: (d) => `set the ${d.m.due} Level due for ${d.m.entry} Level students to NGN ${d.m.amount}`,
  roster_setting_changed: (d) => (d.id === "finance_contact" ? "updated the contact shown to students" : "changed a paying-again rule"),
  budget_submitted: (d) => `submitted a budget for “${d.m.activity}” (${d.m.total})`, budget_revised: (d) => `revised the budget for “${d.m.activity}” (${d.m.total})`,
  budget_approved: (d) => `approved the budget for “${d.m.activity}” (${d.m.total})`, budget_returned: (d) => `asked for changes to “${d.m.activity}”`, budget_rejected: (d) => `rejected the budget for “${d.m.activity}”`,
  budget_form: (d) => `submitted the transfer form for “${d.m.activity}” (${d.m.amount})`, budget_release: (d) => `recorded ${d.m.amount} released for “${d.m.activity}”`,
  budget_expense: (d) => `recorded spending of ${d.m.amount} on “${d.m.activity}”`, budget_confirmed: (d) => `confirmed a receipt of ${d.m.amount} for “${d.m.activity}”`,
  budget_removed: (d) => `removed an entry of ${d.m.amount} from “${d.m.activity}”`, budget_close: (d) => `closed “${d.m.activity}”`, budget_reopen: (d) => `reopened “${d.m.activity}”`,
  budget_account_saved: (d) => `updated the ${d.id} account (${d.m.name}${d.m.active ? "" : ", access off"})`,
  roster_session_started: (d) => `started the ${d.id} session`, roster_session_undone: (d) => `undid the ${d.id} session`,
};
const groupOf = (action) => (action.startsWith("budget_") ? "budgets" : action.startsWith("claim_") ? "claims" : action.startsWith("roster_session") || action.startsWith("login_") || action === "roster_setting_changed" ? "settings" : "students");

export async function readHistory(pool, where = "TRUE", values = []) {
  const rows = (await pool.query(`SELECT a.action, a.actor_type, a.actor_id, a.target_id, a.metadata, a.created_at,
      actor.full_name AS actor_name, t.full_name AS who, t.reg_no, pc.payment_ref, pc.amount_kobo, cs.full_name AS claimant
    FROM audit_logs a
    LEFT JOIN students actor ON a.actor_type = 'student' AND actor.id::text = a.actor_id
    LEFT JOIN students t ON a.target_type IN ('student', 'student_account') AND t.id::text = split_part(a.target_id, ':', 1)
    LEFT JOIN payment_claims pc ON a.target_type = 'payment_claim' AND pc.id::text = a.target_id
    LEFT JOIN students cs ON cs.id = pc.student_id
    WHERE ${where} ORDER BY a.id DESC LIMIT 1000`, values)).rows;
  return rows.filter((r) => TEXT[r.action]).map((r) => {
    const claim = r.payment_ref ? `${r.actor_type === "student" ? "" : `${r.claimant}’s claim, `}NGN ${(Number(r.amount_kobo) / 100).toLocaleString("en-NG")}, reference ${r.payment_ref}` : "a claim";
    const detail = { m: r.metadata || {}, id: r.target_id, who: r.who ? `${r.who} (${r.reg_no})` : "a student", claim };
    return { who: r.actor_type === "student" ? r.actor_name || "A student" : r.actor_id, what: TEXT[r.action](detail), group: groupOf(r.action), at: r.created_at };
  });
}

export function registerHistory(app, { pool, requireFinanceAuth }) {
  const safely = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error("History/contact error:", err.message);
      res.status(500).json({ error: "Something went wrong. Please try again." });
    }
  };
  const contact = async () => (await pool.query("SELECT value FROM app_settings WHERE key = 'finance_contact'")).rows[0]?.value || "";

  app.get("/api/finance/history", requireFinanceAuth, safely(async (_req, res) => res.json({ entries: await readHistory(pool) })));
  // Public, so a student who can't sign in can still find help
  app.get("/api/contact", safely(async (_req, res) => res.json({ contact: await contact() })));
  app.post("/api/finance/contact", requireFinanceAuth, safely(async (req, res) => {
    const value = String(req.body?.contact || "").trim().slice(0, 60);
    if (value && !/^(@[A-Za-z0-9_]{4,32}|\+?[0-9 ]{7,20})$/.test(value)) return res.status(400).json({ error: "Enter a Telegram username like @name, or a phone number." });
    await pool.query("INSERT INTO app_settings (key, value) VALUES ('finance_contact', $1) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()", [value]);
    await pool.query("INSERT INTO audit_logs (actor_type, actor_id, action, target_type, target_id) VALUES ('finance', $1, 'roster_setting_changed', 'setting', 'finance_contact')", [req.financeSession.actor]);
    res.json({ contact: value });
  }));
}
