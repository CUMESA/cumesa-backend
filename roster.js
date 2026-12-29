import { audit } from "./payments.js";
import { moveLevel, followClass } from "./prices.js";

const LEVELS = [100, 200, 300, 400, 500];

export function registerRoster(app, { pool, requireFinanceAuth }) {
  const safely = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error("Roster error:", err.message);
      res.status(500).json({ error: "Couldn’t save that. Nothing was changed." });
    }
  };

  // Checks a student list; adds it only when every row is good
  app.post("/api/finance/roster/import", requireFinanceAuth, safely(async (req, res) => {
    const rows = (Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 1000) : []).map((r, i) => ({
      line: i + 2,
      name: String(r.name || "").trim(),
      reg: String(r.reg_no || "").trim().toUpperCase(),
      matric: String(r.matric_no || "").trim().toUpperCase() || null,
      level: Number(String(r.level || "").replace(/\s*level|l$/i, "")),
      paid: r.paid,
      classmates: r.classmates,
    }));
    if (!rows.length) return res.status(400).json({ error: "The file has no students in it." });
    const known = (await pool.query("SELECT UPPER(reg_no) AS reg, UPPER(matric_no) AS matric FROM students")).rows;
    const regs = new Set(known.map((k) => k.reg));
    const matrics = new Set(known.map((k) => k.matric).filter(Boolean));
    const problems = [];
    for (const r of rows) {
      const say = (text) => problems.push(`Row ${r.line}: ${text}`);
      if (!r.name) say("name is missing");
      if (!r.reg) say("registration number is missing");
      else if (/E\+/.test(r.reg)) say("registration number was changed by the spreadsheet. Format the column as Text");
      else if (regs.has(r.reg)) say(`${r.reg} already exists or is repeated`);
      if (r.matric && matrics.has(r.matric)) say(`matric number ${r.matric} already exists or is repeated`);
      if (!LEVELS.includes(r.level)) say("level must be 100, 200, 300, 400 or 500");
      else if (r.level > 100 && !r.matric) say("matric number is needed from 200 Level up, or the student can’t sign in");
      regs.add(r.reg);
      if (r.matric) matrics.add(r.matric);
    }
    if (problems.length) return res.json({ count: rows.length, problems, added: 0 });
    const apply = req.body?.apply === true;
    let preview;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO students (full_name, reg_no, matric_no, current_level) SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::int[])",
        [rows.map((r) => r.name), rows.map((r) => r.reg), rows.map((r) => r.matric), rows.map((r) => r.level)]);
      await openingRecords(client, rows);
      await followClass(client, rows);
      // The preview is read from the real records, then undone unless Finance chose to add
      const dues = (await client.query(`SELECT s.reg_no, a.due_level AS level, a.amount_ngn AS amount, l.status FROM students s JOIN student_amounts a ON a.student_id = s.id
        LEFT JOIN student_level_dues l ON l.reg_no = s.reg_no AND l.due_level = a.due_level WHERE s.reg_no = ANY($1) ORDER BY a.due_level`, [rows.map((r) => r.reg)])).rows;
      preview = rows.map((r) => ({ name: r.name, reg_no: r.reg, matric_no: r.matric, level: r.level, dues: dues.filter((d) => d.reg_no === r.reg).map(({ level, amount, status }) => ({ level, amount, status: status || "not_paid" })) }));
      if (apply) {
        await audit(client, "finance", req.financeSession.actor, "roster_students_added", "upload", { count: rows.length, reg_nos: rows.map((r) => r.reg) });
        await client.query("COMMIT");
      } else await client.query("ROLLBACK");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    res.json({ count: rows.length, problems: [], added: apply ? rows.length : 0, preview });
  }));

  // For one student whose level is wrong, such as a late probation result
  app.post("/api/finance/roster/level", requireFinanceAuth, safely(async (req, res) => {
    const reg = String(req.body?.reg_no || "").trim();
    const level = Number(req.body?.level);
    const reason = String(req.body?.reason || "").trim();
    if (!reg || !LEVELS.includes(level) || !reason) return res.status(400).json({ error: "Enter the registration number, level and reason." });
    const found = (await pool.query("SELECT id, full_name, current_level, matric_no FROM students WHERE UPPER(reg_no) = UPPER($1)", [reg])).rows[0];
    if (!found) return res.status(404).json({ error: "No student has that registration number." });
    if (level > 100 && !found.matric_no) return res.status(409).json({ error: "This student has no matric number, so can’t be above 100 Level." });
    const summary = { name: found.full_name, from: found.current_level, to: level };
    const keep = req.body?.kind !== "wrong";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await moveLevel(client, found.id, level, keep);
      summary.dues = (await client.query("SELECT due_level AS level, amount_ngn AS amount FROM student_amounts WHERE student_id = $1 ORDER BY due_level", [found.id])).rows;
      // The first call is a rehearsal: it shows the result, then puts everything back
      if (req.body?.apply === true) {
        await audit(client, "finance", req.financeSession.actor, "roster_level_changed", found.id, { name: found.full_name, from: summary.from, to: level, reason });
        await client.query("COMMIT");
      } else await client.query("ROLLBACK");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    res.json(summary);
  }));
}

// A newly added student's history is unknown: earlier dues await confirmation unless the list says they were paid
export async function openingRecords(db, students) {
  const rows = students.flatMap((s) => {
    const paid = new Set(String(s.paid || "").match(/[1-5]00/g) || []);
    return LEVELS.filter((l) => l < s.level || (l === s.level && paid.has(String(l)))).map((l) => [s.reg, l, paid.has(String(l)) ? "paid" : "pending_confirmation"]);
  });
  if (rows.length)
    await db.query("INSERT INTO student_level_dues (reg_no, due_level, status) SELECT * FROM unnest($1::text[], $2::int[], $3::text[]) ON CONFLICT DO NOTHING",
      [rows.map((r) => r[0]), rows.map((r) => r[1]), rows.map((r) => r[2])]);
}
