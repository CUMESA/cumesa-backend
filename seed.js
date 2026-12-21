import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "csv-parse/sync";
import dotenv from "dotenv";
import pg from "pg";

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

dotenv.config({ path: path.join(__dirname, ".env") });

if (!process.env.DATABASE_URL) {
  throw new Error("Missing DATABASE_URL in .env");
}

const argFile = process.argv[2] || "students.csv";
const argLevel = process.argv[3] ? Number.parseInt(process.argv[3], 10) : null;
const csvPath = path.isAbsolute(argFile) ? argFile : path.join(__dirname, argFile);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: true },
});

const rawCsv = fs.readFileSync(csvPath, "utf8");
const rows = parse(rawCsv, {
  columns: true,
  skip_empty_lines: true,
  trim: true,
});

const pick = (row, keys) => {
  for (const k of keys) {
    if (row[k] !== undefined && String(row[k]).trim() !== "") {
      return String(row[k]).trim();
    }
  }
  return null;
};

const normalizeProgram = (val, level) => {
  if (!val) return level === 100 ? null : "mechanical";
  const v = val.toLowerCase();
  if (v.includes("mechatron")) return "mechatronics";
  if (v.includes("mech")) return "mechanical";
  return v;
};

const client = await pool.connect();

try {
  await client.query("BEGIN");

  let imported = 0;

  for (const row of rows) {
    const rawName = pick(row, ["NAMES", "full_name", "name"]);
    const rawReg = pick(row, ["REG NO", "reg_no", "REG_NO"]);
    const rawMatric = pick(row, ["MATRIC NO", "matric_no", "MATRIC_NO"]);
    const rawProgram = pick(row, ["PROGRAM", "program", "TRACK", "track"]);
    const levelVal =
      argLevel ?? Number.parseInt(pick(row, ["current_level", "level"]) || "", 10);

    // Skip blank/footer rows
    if (!rawName && !rawReg && !rawMatric) continue;

    if (!Number.isInteger(levelVal)) {
      throw new Error(`Missing/invalid level for ${rawMatric || rawReg || rawName}`);
    }

    // Upper-level sheets may put matric numbers under REG NO
    let matricNo = rawMatric ? rawMatric.toUpperCase() : null;
    let regNo = rawReg ? rawReg.toUpperCase() : null;

    if (!matricNo && regNo && /^\d{2}[A-Z]{2}\d+/i.test(regNo) && levelVal >= 200) {
      matricNo = regNo;
      regNo = null;
    }

    if (!matricNo && !regNo) {
      throw new Error(`Row missing both matric_no and reg_no: ${rawName}`);
    }

    const program = normalizeProgram(rawProgram, levelVal);

    let studentId;
    if (matricNo) {
      const res = await client.query(
        `INSERT INTO students (reg_no, matric_no, full_name, current_level, program, status)
         VALUES ($1, $2, $3, $4, $5, 'active')
         ON CONFLICT (matric_no) DO UPDATE
           SET reg_no = COALESCE(EXCLUDED.reg_no, students.reg_no),
               full_name = EXCLUDED.full_name,
               current_level = EXCLUDED.current_level,
               program = COALESCE(EXCLUDED.program, students.program),
               status = 'active'
         RETURNING id`,
        [regNo, matricNo, rawName, levelVal, program]
      );
      studentId = res.rows[0].id;
    } else {
      // 100L students don't have matric_no yet; match by reg_no without needing a reg_no UNIQUE constraint
      const existing = await client.query(
        `SELECT id
         FROM students
         WHERE UPPER(reg_no) = UPPER($1)
           AND matric_no IS NULL
         LIMIT 1`,
        [regNo]
      );

      if (existing.rows.length > 0) {
        studentId = existing.rows[0].id;
        await client.query(
          `UPDATE students
           SET full_name = COALESCE($1, full_name),
               current_level = $2,
               program = COALESCE($3, program),
               status = 'active'
           WHERE id = $4`,
          [rawName, levelVal, program, studentId]
        );
      } else {
        const res = await client.query(
          `INSERT INTO students (reg_no, matric_no, full_name, current_level, program, status)
           VALUES ($1, NULL, $2, $3, $4, 'active')
           RETURNING id`,
          [regNo, rawName, levelVal, program]
        );
        studentId = res.rows[0].id;
      }
    }

    // Optional dues upsert only if the CSV includes dues_code & amount_kobo
    const duesCode = pick(row, ["dues_code", "code"]);
    const rawAmount = pick(row, ["amount_kobo"]);
    if (duesCode && rawAmount !== null) {
      const amountKobo = Number.parseInt(rawAmount, 10);
      if (!Number.isInteger(amountKobo) || amountKobo < 0) {
        throw new Error(`Invalid amount_kobo for ${matricNo || regNo || rawName}`);
      }

      const title = pick(row, ["title", "label"]) || duesCode;
      const isExtraYear = levelVal >= 600;
      const dueStatus = pick(row, ["status"]) || "unpaid";

      const catalogRes = await client.query(
        `INSERT INTO dues_catalog (code, label, level, amount_kobo, is_extra_year, active)
         VALUES ($1, $2, $3, $4, $5, true)
         ON CONFLICT (code) DO UPDATE
           SET label = EXCLUDED.label,
               level = EXCLUDED.level,
               amount_kobo = EXCLUDED.amount_kobo,
               is_extra_year = EXCLUDED.is_extra_year,
               active = EXCLUDED.active
         RETURNING id`,
        [duesCode, title, levelVal, amountKobo, isExtraYear]
      );
      const catalogId = catalogRes.rows[0].id;

      await client.query(
        `INSERT INTO student_dues (
           student_id, catalog_id, code, label, level, amount_kobo, is_extra_year, status, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (student_id, code) DO UPDATE
           SET catalog_id = EXCLUDED.catalog_id,
               label = EXCLUDED.label,
               level = EXCLUDED.level,
               amount_kobo = EXCLUDED.amount_kobo,
               is_extra_year = EXCLUDED.is_extra_year,
               status = CASE
                 WHEN student_dues.status IN ('paid', 'verified') THEN student_dues.status
                 ELSE EXCLUDED.status
               END,
               updated_at = NOW()`,
        [studentId, catalogId, duesCode, title, levelVal, amountKobo, isExtraYear, dueStatus]
      );
    }

    imported++;
  }

  await client.query("COMMIT");
  console.log(
    `Imported/updated ${imported} students from ${path.basename(csvPath)} (level ${argLevel ?? "CSV"}).`
  );
} catch (err) {
  await client.query("ROLLBACK");
  console.error("Seed failed, rolled back:", err.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}