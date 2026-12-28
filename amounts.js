import { audit } from "./payments.js";
import { limitAttempts, financeLogin } from "./security.js";

// What each class was charged for each level. Finance corrects it here instead of in the database.
export function registerAmounts(app, { pool, requireFinanceAuth, envUser, envPasscode }) {
  app.get("/api/finance/amounts", requireFinanceAuth, async (_req, res) => {
    try {
      res.json({ rows: (await pool.query("SELECT entry_level, due_level, amount_ngn, session_label FROM cohort_dues ORDER BY entry_level, due_level")).rows });
    } catch (err) {
      console.error("Amounts error:", err.message);
      res.status(500).json({ error: "Couldn’t load the amounts." });
    }
  });

  app.post("/api/finance/amounts", requireFinanceAuth, limitAttempts, async (req, res) => {
    try {
      const login = await financeLogin(pool, envUser, envPasscode);
      if (!login.matches(login.username, String(req.body?.passcode || ""))) return res.status(403).json({ error: "Your passcode is wrong." });
      const changes = (Array.isArray(req.body?.changes) ? req.body.changes : []).slice(0, 25);
      if (!changes.length || changes.some((c) => !Number.isInteger(Number(c.amount)) || !(Number(c.amount) > 0))) return res.status(400).json({ error: "Use whole amounts in naira." });
      for (const c of changes) {
        const done = await pool.query("UPDATE cohort_dues SET amount_ngn = $3, amount_words = $4 WHERE entry_level = $1 AND due_level = $2", [Number(c.entry), Number(c.due), Number(c.amount), `NGN ${Number(c.amount)}`]);
        if (done.rowCount) await audit(pool, "finance", req.financeSession.actor, "roster_amount_changed", `${c.entry}-${c.due}`, { entry: Number(c.entry), due: Number(c.due), amount: Number(c.amount) });
      }
      res.json({ ok: true });
    } catch (err) {
      console.error("Amounts error:", err.message);
      res.status(500).json({ error: "Couldn’t save the amounts." });
    }
  });
}
