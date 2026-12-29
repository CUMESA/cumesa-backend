import { audit } from "./payments.js";
import { limitAttempts, financeLogin } from "./security.js";

const LEVELS = [100, 200, 300, 400, 500];
const SETTINGS = { repeaters: "repeaters_pay_again", extra: "extra_year_pay_again" };
const COPY = "student_id, due_level, amount_ngn, session_label, amount_words";

const settings = async (db) => {
  const rows = (await db.query("SELECT key, value FROM app_settings WHERE key = ANY($1)", [Object.values(SETTINGS)])).rows;
  return Object.fromEntries(Object.entries(SETTINGS).map(([name, key]) => [name, rows.some((r) => r.key === key && r.value === "true")]));
};
const insertRows = (db, table, rows) =>
  rows.length ? db.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`, [JSON.stringify(rows)]) : null;

// A held-back student who must pay again: the old payment is kept in history and the due reopens
async function payAgain(db, student, label, amount, undo) {
  const level = student.current_level;
  const listed = (await db.query("SELECT reg_no, due_level, status FROM student_level_dues WHERE UPPER(reg_no) = UPPER($1) AND due_level = $2", [student.reg_no, level])).rows[0];
  if (!["paid", "verified"].includes(String(listed?.status).toLowerCase())) return;
  undo.statuses.push(listed);
  await db.query("UPDATE student_level_dues SET status = 'not_paid', updated_at = NOW() WHERE UPPER(reg_no) = UPPER($1) AND due_level = $2", [student.reg_no, level]);
  const old = (await db.query("SELECT id, level, code FROM student_dues WHERE student_id = $1 AND level = $2", [student.id, level])).rows;
  undo.archived.push(...old);
  await db.query("UPDATE student_dues SET code = code || '@' || $3, level = NULL WHERE student_id = $1 AND level = $2", [student.id, level, label]);
  await db.query("UPDATE frozen_dues SET amount_ngn = $3, session_label = $4 WHERE student_id = $1 AND due_level = $2", [student.id, level, amount, label]);
}

// Used when a late result moves someone back down after a new session started
export async function holdBack(db, studentId, level) {
  const last = (await db.query("SELECT label, snapshot FROM session_rollovers ORDER BY started_at DESC LIMIT 1")).rows[0];
  const before = last?.snapshot.students.find((s) => s.id === studentId);
  if (!before || before.level !== level) return;
  const student = (await db.query("SELECT id, reg_no, current_level FROM students WHERE id = $1", [studentId])).rows[0];
  await db.query("DELETE FROM frozen_dues WHERE student_id = $1 AND due_level <= $2", [studentId, level]);
  const old = last.snapshot.cohort.filter((c) => c.entry_level === level && c.due_level <= level);
  await insertRows(db, "frozen_dues", old.map((c) => ({ student_id: studentId, due_level: c.due_level, amount_ngn: c.amount_ngn, session_label: c.session_label, amount_words: c.amount_words })));
  const rules = await settings(db);
  if (level === 500 ? rules.extra : rules.repeaters) {
    const price = (await db.query("SELECT amount_ngn FROM cohort_dues WHERE entry_level = $1 AND due_level = $1", [level])).rows[0]?.amount_ngn;
    await payAgain(db, student, last.label, price, { statuses: [], archived: [] });
  }
}

export function registerSessions(app, { pool, requireFinanceAuth, envUser, envPasscode }) {
  const transaction = async (fn) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(hashtext('session-rollover'))");
      const out = await fn(db);
      await db.query("COMMIT");
      return out;
    } catch (err) {
      await db.query("ROLLBACK");
      throw err;
    } finally {
      db.release();
    }
  };
  const refuse = (message) => Object.assign(new Error(message), { shown: true });
  const safely = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (!err.shown) console.error("Session error:", err.message);
      res.status(err.shown ? 409 : 500).json({ error: err.shown ? err.message : "Something went wrong. Nothing was changed." });
    }
  };
  // Undo is only safe while nobody has claimed or been approved since the start
  const lastRollover = async (db) => (await db.query(`SELECT label, started_at, NOT EXISTS (SELECT 1 FROM payment_claims p WHERE p.submitted_at > r.started_at OR p.verified_at > r.started_at) AS can_undo
    FROM session_rollovers r ORDER BY started_at DESC LIMIT 1`)).rows[0];

  app.get("/api/finance/session", requireFinanceAuth, safely(async (_req, res) => {
    const current = (await pool.query("SELECT entry_level AS level, amount_ngn AS amount, session_label AS session FROM cohort_dues WHERE entry_level = due_level ORDER BY entry_level")).rows;
    res.json({ current, last: (await lastRollover(pool)) || null, settings: await settings(pool) });
  }));

  app.post("/api/finance/session/settings", requireFinanceAuth, safely(async (req, res) => {
    const key = SETTINGS[req.body?.name];
    if (!key) throw refuse("Unknown setting.");
    const value = String(req.body.value === true);
    await pool.query("INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()", [key, value]);
    await audit(pool, "finance", req.financeSession.actor, "roster_setting_changed", key, { value });
    res.json({ ok: true });
  }));

  // Preview unless apply is true
  app.post("/api/finance/session/start", requireFinanceAuth, safely(async (req, res, next) => {
    const label = String(req.body?.label || "").trim();
    const amounts = Object.fromEntries(LEVELS.map((l) => [l, Number(req.body?.amounts?.[l])]));
    const year = Number(label.match(/^(\d{4})\/(\d{4})$/)?.[1]);
    if (!year || !label.endsWith(`/${year + 1}`)) throw refuse("Write the session like 2027/2028.");
    if (Object.values(amounts).some((a) => !Number.isInteger(a) || a <= 0)) throw refuse("Enter a whole amount in naira for every level.");
    const held = new Set(String(req.body?.held || "").toUpperCase().split(/[\s,;]+/).filter(Boolean));
    const apply = req.body?.apply === true;
    if (apply) {
      const login = await financeLogin(pool, envUser, envPasscode);
      if (!login.matches(login.username, String(req.body?.passcode || ""))) throw refuse("Your passcode is wrong.");
    }
    const summary = await transaction(async (db) => {
      const newest = (await db.query("SELECT MAX(session_label) AS s FROM cohort_dues")).rows[0].s;
      if (label <= newest) throw refuse(`The new session must come after ${newest}.`);
      const students = (await db.query("SELECT id, reg_no, current_level, status FROM students WHERE status = 'active'")).rows;
      const known = new Set(students.map((s) => s.reg_no.toUpperCase()));
      const unknown = [...held].filter((r) => !known.has(r));
      if (unknown.length) throw refuse(`No active student has: ${unknown.slice(0, 8).join(", ")}`);
      const stays = students.filter((s) => held.has(s.reg_no.toUpperCase()));
      const moves = students.filter((s) => !held.has(s.reg_no.toUpperCase()));
      const graduating = moves.filter((s) => s.current_level === 500);
      const rising = moves.filter((s) => s.current_level < 500);
      const out = { label, held: stays.length, graduating: graduating.length, moving: Object.fromEntries(LEVELS.slice(0, 4).map((l) => [l, rising.filter((s) => s.current_level === l).length])) };
      if (!apply) return out;

      const cohort = (await db.query("SELECT * FROM cohort_dues")).rows;
      const frozen = (await db.query("SELECT * FROM frozen_dues")).rows;
      const snapshot = { cohort, frozen, students: students.map((s) => ({ id: s.id, level: s.current_level })), statuses: [], archived: [] };
      // 1. Fix the prices of everyone who won't simply follow their class
      const fix = [...stays, ...graduating].map((s) => s.id);
      await db.query(`INSERT INTO frozen_dues (${COPY}) SELECT ${COPY} FROM student_amounts WHERE student_id = ANY($1::uuid[]) ON CONFLICT DO NOTHING`, [fix]);
      // Anyone held back earlier and now moving up gains the new level at the new price
      for (const s of rising)
        if (frozen.some((f) => f.student_id === s.id))
          await db.query(`INSERT INTO frozen_dues (${COPY}) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [s.id, s.current_level + 100, amounts[s.current_level + 100], label, `NGN ${amounts[s.current_level + 100]}`]);
      // 2. Move people
      await db.query("UPDATE students SET status = 'graduated' WHERE id = ANY($1::uuid[])", [graduating.map((s) => s.id)]);
      await db.query("UPDATE students SET current_level = current_level + 100 WHERE id = ANY($1::uuid[])", [rising.map((s) => s.id)]);
      // 3. Each class keeps what it was charged before, plus the new amount for its new level
      const next = LEVELS.flatMap((entry) => LEVELS.filter((due) => due <= entry).map((due) => {
        const old = cohort.find((c) => c.entry_level === entry - 100 && c.due_level === due);
        const amount = due === entry ? amounts[entry] : old?.amount_ngn;
        return amount && { entry, due, amount, label: due === entry ? label : old.session_label, words: due === entry ? `NGN ${amount}` : old.amount_words };
      }).filter(Boolean));
      for (const n of next)
        await db.query(`INSERT INTO cohort_dues (entry_level, due_level, session_label, amount_ngn, amount_words) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (entry_level, due_level) DO UPDATE SET session_label = $3, amount_ngn = $4, amount_words = $5`, [n.entry, n.due, n.label, n.amount, n.words]);
      // 4. Optional: held-back students pay again
      const rules = await settings(db);
      for (const s of stays)
        if (s.current_level === 500 ? rules.extra : rules.repeaters) await payAgain(db, s, label, amounts[s.current_level], snapshot);
      await db.query("INSERT INTO session_rollovers (label, snapshot) VALUES ($1,$2)", [label, snapshot]);
      await audit(db, "finance", req.financeSession.actor, "roster_session_started", label, out);
      return out;
    });
    res.json({ ...summary, applied: apply });
  }));

  app.post("/api/finance/session/undo", requireFinanceAuth, limitAttempts, safely(async (req, res) => {
    const login = await financeLogin(pool, envUser, envPasscode);
    if (!login.matches(login.username, String(req.body?.passcode || ""))) throw refuse("Your passcode is wrong.");
    await transaction(async (db) => {
      const last = await lastRollover(db);
      if (!last?.can_undo) throw refuse("This can’t be undone: there are claims or approvals since the session started.");
      const { snapshot } = (await db.query("SELECT snapshot FROM session_rollovers WHERE label = $1", [last.label])).rows[0];
      for (const s of snapshot.students) await db.query("UPDATE students SET current_level = $2, status = 'active' WHERE id = $1", [s.id, s.level]);
      await db.query("DELETE FROM cohort_dues");
      await insertRows(db, "cohort_dues", snapshot.cohort);
      await db.query("DELETE FROM frozen_dues");
      await insertRows(db, "frozen_dues", snapshot.frozen);
      for (const s of snapshot.statuses) await db.query("UPDATE student_level_dues SET status = $3 WHERE reg_no = $1 AND due_level = $2", [s.reg_no, s.due_level, s.status]);
      for (const d of snapshot.archived) await db.query("UPDATE student_dues SET level = $2, code = $3 WHERE id = $1", [d.id, d.level, d.code]);
      await db.query("DELETE FROM session_rollovers WHERE label = $1", [last.label]);
      await audit(db, "finance", req.financeSession.actor, "roster_session_undone", last.label);
    });
    res.json({ ok: true });
  }));
}
