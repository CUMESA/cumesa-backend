import "dotenv/config";
import fs from "fs";
import path from "path";
import pg from "pg";

const { Pool } = pg;

const CSV_FILES = [
  "MECHANICAL ENGINEERING 2026_2027 DATABASE FOR WEBSITE CREATION - 100 Level.csv",
  "MECHANICAL ENGINEERING 2026_2027 DATABASE FOR WEBSITE CREATION - 200 Level.csv",
  "MECHANICAL ENGINEERING 2026_2027 DATABASE FOR WEBSITE CREATION - 300 Level.csv",
  "MECHANICAL ENGINEERING 2026_2027 DATABASE FOR WEBSITE CREATION - 400 Level.csv",
  "MECHANICAL ENGINEERING 2026_2027 DATABASE FOR WEBSITE CREATION - 500 Level.csv",
];

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  const clean = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '"') {
      if (inQuotes && clean[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      row.push(cell.trim());
      cell = "";
    } else if ((ch === "\n" || ch === "\r") && !inQuotes) {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length || row.length) {
    row.push(cell.trim());
    if (row.some((c) => c !== "")) rows.push(row);
  }
  return rows;
}

function normalizeStatus(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "paid" || s === "verified" || s === "approved") return "paid";
  if (
    s === "pending" ||
    s === "pending confirmation" ||
    s === "pending_confirmation" ||
    s === "pending_verification"
  ) {
    return "pending_confirmation";
  }
  return "not_paid";
}

function normalizeProgram(raw) {
  const val = String(raw || "").trim();
  if (!val) return "";
  const lower = val.toLowerCase().replace(/\s+/g, " ");
  if (lower.includes("mechatronic")) return "Mechatronics Engineering";
  if (lower.includes("mechanical") || lower === "mech" || lower.startsWith("mech ")) {
    return "Mechanical Engineering";
  }
  return val;
}

function detectFileLevel(fileName) {
  const match = String(fileName).match(/\b([1-5]00)\s*level\b/i);
  return match ? Number(match[1]) : null;
}

async function upsertStudent(client, { regNo, matricNo, fullName, program, currentLevel }) {
  const safeName = fullName || regNo;
  const cleanReg = String(regNo || "").trim().toUpperCase();
  const cleanMatric = matricNo ? String(matricNo).trim().toUpperCase() : null;

  const updated = await client.query(
    `
    UPDATE students
    SET
      full_name = COALESCE(NULLIF($2, ''), full_name),
      matric_no = COALESCE(NULLIF($3, ''), matric_no),
      program = COALESCE(NULLIF($4, ''), program),
      current_level = COALESCE($5, current_level)
    WHERE UPPER(TRIM(reg_no)) = UPPER(TRIM($1))
       OR ($3::text IS NOT NULL AND UPPER(TRIM(matric_no)) = UPPER(TRIM($3)))
    `,
    [cleanReg, safeName, cleanMatric, program || null, currentLevel]
  );

  if (updated.rowCount === 0) {
    await client.query(
      `
      INSERT INTO students (reg_no, full_name, matric_no, program, current_level)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (matric_no) DO UPDATE
      SET
        full_name = COALESCE(NULLIF(EXCLUDED.full_name, ''), students.full_name),
        program = COALESCE(NULLIF(EXCLUDED.program, ''), students.program),
        current_level = COALESCE(EXCLUDED.current_level, students.current_level)
      `,
      [cleanReg, safeName, cleanMatric, program || null, currentLevel ?? 100]
    );
  }
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl:
    process.env.DATABASE_URL?.includes("localhost") ||
    process.env.DATABASE_URL?.includes("127.0.0.1")
      ? false
      : { rejectUnauthorized: false },
});

async function main() {
  const client = await pool.connect();
  let totalUpserted = 0;
  let totalStudentsTouched = 0;

  try {
    await client.query("BEGIN");

    await client.query(`
      ALTER TABLE students
      ADD COLUMN IF NOT EXISTS program text
    `);

    for (const file of CSV_FILES) {
      const fullPath = path.resolve(process.cwd(), file);
      if (!fs.existsSync(fullPath)) {
        console.log(`Skipping ${file} (not found)`);
        continue;
      }

      const rows = parseCsv(fs.readFileSync(fullPath, "utf8"));
      if (rows.length < 2) continue;

      const headers = rows[0].map((h) => h.trim().toLowerCase());
      const regIdx = headers.findIndex((h) =>
        ["reg no", "reg. no", "reg.no", "reg_no", "regno", "registration number", "registration no"].includes(h)
      );
      if (regIdx === -1) {
        console.warn(`No REG NO column found in ${file}, skipping.`);
        continue;
      }

      const nameIdx = headers.findIndex((h) =>
        ["names", "name", "full name", "full_name", "student name"].includes(h)
      );
      const matricIdx = headers.findIndex((h) =>
        ["matric no", "matric_no", "matricno", "matriculation number"].includes(h)
      );
      const programIdx = headers.findIndex((h) =>
        ["program", "programme", "option", "track", "department", "course"].includes(h)
      );

      const levelCols = [];
      for (const lvl of [100, 200, 300, 400, 500]) {
        const idx = headers.findIndex(
          (h) => h === `${lvl} level` || h === `${lvl}l` || h === String(lvl)
        );
        if (idx !== -1) levelCols.push({ level: lvl, idx });
      }
      if (!levelCols.length) {
        const statusIdx = headers.indexOf("status");
        if (statusIdx !== -1) levelCols.push({ level: 100, idx: statusIdx });
      }

      const fileLevel = detectFileLevel(file);
      let fileCount = 0;
      let fileStudents = 0;

      for (let r = 1; r < rows.length; r++) {
        const cols = rows[r];
        const regNo = String(cols[regIdx] || "").trim().toUpperCase();
        if (!regNo) continue;

        const fullName = nameIdx !== -1 ? String(cols[nameIdx] || "").trim() : "";
        const matricNo = matricIdx !== -1 ? String(cols[matricIdx] || "").trim().toUpperCase() : "";
        const rawProgram = programIdx !== -1 ? normalizeProgram(cols[programIdx]) : "";
        const program =
          rawProgram ||
          (fileLevel && fileLevel >= 200 ? "Mechanical Engineering" : "");

        await upsertStudent(client, {
          regNo,
          matricNo,
          fullName,
          program,
          currentLevel: fileLevel,
        });
        fileStudents++;
        totalStudentsTouched++;

        for (const { level, idx } of levelCols) {
          const rawVal = cols[idx];
          if (rawVal === undefined || String(rawVal).trim() === "") continue;
          const status = normalizeStatus(rawVal);

          await client.query(
            `
            INSERT INTO student_level_dues (reg_no, due_level, status, updated_at)
            VALUES ($1, $2, $3, NOW())
            ON CONFLICT (reg_no, due_level)
            DO UPDATE SET status = EXCLUDED.status, updated_at = NOW()
            WHERE LOWER(student_level_dues.status) NOT IN ('paid', 'verified')
            `,
            [regNo, level, status]
          );
          fileCount++;
          totalUpserted++;
        }
      }

      console.log(
        `Imported ${fileCount} level-status entries and touched ${fileStudents} students from ${file}`
      );
    }

    await client.query("COMMIT");
    console.log(
      `Done! Total records upserted into student_level_dues: ${totalUpserted} | Students touched: ${totalStudentsTouched}`
    );
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Import failed:", err);
  } finally {
    client.release();
    await pool.end();
  }
}

main();