import { audit } from "./payments.js";
import { moveLevel, followClass } from "./prices.js";
import { openingRecords } from "./roster.js";
import { limitAttempts, financeLogin } from "./security.js";

const LEVELS = [100, 200, 300, 400, 500];
const up = (v) => String(v || "").trim().toUpperCase();

export function registerCorrections(app, { pool, requireFinanceAuth, envUser, envPasscode }) {
  const refuse = (message) => Object.assign(new Error(message), { shown: true });
  const inTransaction = (handler) => async (req, res) => {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const out = await handler(req, db);
      await db.query("COMMIT");
      res.json(out);
    } catch (err) {
      await db.query("ROLLBACK");
      if (!err.shown) console.error("Correction error:", err.message);
      res.status(err.shown ? 409 : 500).json({ error: err.shown ? err.message : "Something went wrong. Nothing was changed." });
    } finally {
      db.release();
    }
  };

  // Lists the differences; only the ticked ones (apply) are changed. Nobody is ever deleted.
  app.post("/api/finance/roster/compare", requireFinanceAuth, inTransaction(async (req, db) => {
    const rows = (Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 2000) : []).map((r) => ({
      name: String(r.name || "").trim(), reg: up(r.reg_no), matric: up(r.matric_no) || null, level: Number(String(r.level || "").replace(/\s*level|l$/i, "")), paid: r.paid, classmates: r.classmates,
    }));
    if (!rows.length) throw refuse("The file has no students in it.");
    const students = (await db.query("SELECT id, reg_no, matric_no, full_name, current_level, status FROM students")).rows;
    const byReg = new Map(students.map((s) => [up(s.reg_no), s]));
    const listed = new Set();
    const changes = [];
    const problems = [];
    for (const [i, r] of rows.entries()) {
      const bad = !r.name || !r.reg || !LEVELS.includes(r.level) || /E\+/.test(r.reg) ? "name, reg number or level is missing or wrong"
        : listed.has(r.reg) ? `${r.reg} is repeated` : r.level > 100 && !r.matric && !byReg.get(r.reg)?.matric_no ? "matric number is needed from 200 Level up" : null;
      listed.add(r.reg);
      if (bad) { problems.push(`Row ${i + 2}: ${bad}`); continue; }
      const s = byReg.get(r.reg);
      const clash = r.matric && students.find((x) => up(x.matric_no) === r.matric && x !== s);
      if (clash) { problems.push(`Row ${i + 2}: matric ${r.matric} belongs to ${clash.reg_no}. Check the reg number by hand`); continue; }
      if (!s) { changes.push({ type: "add", reg: r.reg, text: `${r.name} · ${r.level} Level`, row: r }); continue; }
      if (s.status !== "active") changes.push({ type: "return", reg: r.reg, text: `${s.full_name} is marked ${s.status}; make active`, id: s.id });
      if (s.current_level !== r.level) changes.push({ type: "level", reg: r.reg, text: `${s.full_name}: ${s.current_level} → ${r.level} Level`, id: s.id, row: r, from: s.current_level });
      const nameDiffers = up(s.full_name).split(/\W+/).sort().join(" ") !== up(r.name).split(/\W+/).sort().join(" ");
      if (nameDiffers || (r.matric && up(s.matric_no) !== r.matric))
        changes.push({ type: "details", reg: r.reg, text: `${s.full_name} (${s.matric_no || "no matric"}) → ${r.name} (${r.matric || s.matric_no || "no matric"})`, id: s.id, row: r });
    }
    // Only levels that appear in the file are checked for people who are absent from it
    const covered = new Set(rows.map((r) => r.level));
    for (const s of students)
      if (s.status === "active" && covered.has(s.current_level) && !listed.has(up(s.reg_no)))
        changes.push({ type: "left", reg: up(s.reg_no), text: `${s.full_name} · ${s.current_level} Level`, id: s.id });

    const chosen = new Set(Array.isArray(req.body?.apply) ? req.body.apply : []);
    const picked = changes.filter((c) => chosen.has(`${c.type}:${c.reg}`));
    // Matric numbers go in first, so a move above 100 Level has one
    picked.sort((a, b) => (a.type === "level") - (b.type === "level"));
    for (const c of picked) {
      if (c.type === "add") await db.query("INSERT INTO students (full_name, reg_no, matric_no, current_level) VALUES ($1,$2,$3,$4)", [c.row.name, c.reg, c.row.matric, c.row.level]);
      if (c.type === "add") {
        await openingRecords(db, [c.row]);
        await followClass(db, [c.row]);
      }
      if (c.type === "details") await db.query("UPDATE students SET full_name = $2, matric_no = COALESCE($3, matric_no) WHERE id = $1", [c.id, c.row.name, c.row.matric]);
      if (c.type === "return") await db.query("UPDATE students SET status = 'active' WHERE id = $1", [c.id]);
      if (c.type === "left") await db.query("UPDATE students SET status = 'suspended' WHERE id = $1", [c.id]);
      if (c.type === "level") {
        await moveLevel(db, c.id, c.row.level, c.row.level < c.from && req.body?.keep !== false);
      }
      await audit(db, "finance", req.financeSession.actor, `roster_${c.type}`, c.id || c.reg, { change: c.text });
    }
    return { changes: changes.map(({ type, reg, text }) => ({ type, reg, text })), problems, applied: picked.length };
  }));

  // Removes (or puts back) a "paid" mark that came from the old spreadsheet
  app.post("/api/finance/students/:id/mark", requireFinanceAuth, limitAttempts, inTransaction(async (req, db) => {
    const level = Number(req.body?.level);
    const reason = String(req.body?.reason || "").trim();
    const restore = req.body?.restore === true;
    const login = await financeLogin(pool, envUser, envPasscode);
    if (!login.matches(login.username, String(req.body?.passcode || ""))) throw refuse("Your passcode is wrong.");
    if (!reason || !LEVELS.includes(level)) throw refuse("Give a reason.");
    const s = (await db.query("SELECT id, reg_no FROM students WHERE id::text = $1", [req.params.id])).rows[0];
    if (!s) throw refuse("Student not found.");
    const target = `${s.id}:${level}`;
    const claim = await db.query("SELECT 1 FROM payment_claims p JOIN student_dues d ON d.id = p.due_id WHERE p.student_id = $1 AND d.level = $2 AND p.status = 'verified'", [s.id, level]);
    if (claim.rowCount) throw refuse("This due has an approved claim. Use Reverse approval on the claim instead.");
    const last = (await db.query("SELECT action FROM audit_logs WHERE target_type = 'student' AND target_id = $1 AND action LIKE 'roster_paid_%' ORDER BY id DESC LIMIT 1", [target])).rows[0];
    if (restore && last?.action !== "roster_paid_removed") throw refuse("There is no removed mark to restore.");
    const changed = await db.query("UPDATE student_level_dues SET status = $3, updated_at = NOW() WHERE UPPER(reg_no) = UPPER($1) AND due_level = $2 AND LOWER(status) = ANY($4)",
      [s.reg_no, level, restore ? "paid" : "not_paid", restore ? ["not_paid"] : ["paid", "verified"]]);
    if (!changed.rowCount) throw refuse("There is nothing to change for that due.");
    await db.query("UPDATE student_dues SET status = $3 WHERE student_id = $1 AND level = $2 AND status <> 'waived'", [s.id, level, restore ? "paid" : "unpaid"]);
    await audit(db, "finance", req.financeSession.actor, restore ? "roster_paid_restored" : "roster_paid_removed", target, { reason });
    return { ok: true };
  }));
}
