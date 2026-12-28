// A student's prices belong to the class they started with, not to whatever level they are in now.
import { holdBack } from "./sessions.js";

const COPY = "student_id, due_level, amount_ngn, session_label, amount_words";
const fromClass = `INSERT INTO frozen_dues (${COPY}) SELECT $1, due_level, amount_ngn, session_label, amount_words FROM cohort_dues WHERE entry_level = $2 AND due_level <= $3 ON CONFLICT DO NOTHING`;

// keep = probation or repeating. Otherwise the old level was a mistake and they take the new class's prices.
export async function moveLevel(db, studentId, level, keep) {
  if (keep) await db.query(`INSERT INTO frozen_dues (${COPY}) SELECT ${COPY} FROM student_amounts WHERE student_id = $1 ON CONFLICT DO NOTHING`, [studentId]);
  else await db.query("DELETE FROM frozen_dues WHERE student_id = $1", [studentId]);
  await db.query("UPDATE students SET current_level = $2, status = 'active' WHERE id = $1", [studentId, level]);
  if (!keep) return;
  // Any level they have never been charged for comes from the level they are joining
  await db.query(fromClass, [studentId, level, level]);
  await holdBack(db, studentId, level);
}

// A newly added student who is behind their original classmates gets those classmates' prices
export async function followClass(db, students) {
  for (const s of students) {
    const classLevel = Number(String(s.classmates || "").match(/[1-5]00/)?.[0]);
    if (!(classLevel > s.level)) continue;
    const id = (await db.query("SELECT id FROM students WHERE reg_no = $1", [s.reg])).rows[0]?.id;
    if (id) await db.query(fromClass, [id, classLevel, s.level]);
  }
}
