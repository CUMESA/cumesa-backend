import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "csv-parse/sync";
import dotenv from "dotenv";
import pg from "pg";

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const csvPath = path.join(__dirname, "students.csv");

dotenv.config({ path: path.join(__dirname, ".env") });

if (!process.env.DATABASE_URL) {
  throw new Error("Missing DATABASE_URL in .env");
}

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

const client = await pool.connect();

try {
  await client.query("BEGIN");

  for (const row of rows) {
    const level = Number.parseInt(row.current_level, 10);
    const amountKobo = Number.parseInt(row.amount_kobo, 10);

    if (!Number.isInteger(level) || !Number.isInteger(amountKobo) || amountKobo < 0) {
      throw new Error(`Invalid level or amount_kobo for ${row.reg_no || row.matric_no}`);
    }

    const isExtraYear = level >= 600;
    const dueStatus = row.status || "unpaid";

    const studentRes = await client.query(
      `INSERT INTO students (reg_no, matric_no, full_name, current_level, status)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (matric_no) DO UPDATE
         SET reg_no = EXCLUDED.reg_no,
             full_name = EXCLUDED.full_name,
             current_level = EXCLUDED.current_level,
             status = EXCLUDED.status
       RETURNING id`,
      [row.reg_no, row.matric_no, row.full_name, level, "active"]
    );
    const studentId = studentRes.rows[0].id;

    const catalogRes = await client.query(
      `INSERT INTO dues_catalog (code, label, level, amount_kobo, is_extra_year, active)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (code) DO UPDATE
         SET label = EXCLUDED.label,
             level = EXCLUDED.level,
             amount_kobo = EXCLUDED.amount_kobo,
             is_extra_year = EXCLUDED.is_extra_year,
             active = EXCLUDED.active
       RETURNING id`,
      [row.dues_code, row.title, level, amountKobo, isExtraYear, true]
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
             status = EXCLUDED.status,
             updated_at = NOW()`,
      [studentId, catalogId, row.dues_code, row.title, level, amountKobo, isExtraYear, dueStatus]
    );
  }

  await client.query("COMMIT");
  console.log(`Seeded ${rows.length} rows cleanly.`);
} catch (err) {
  await client.query("ROLLBACK");
  console.error("Seed failed, rolled back:", err.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}