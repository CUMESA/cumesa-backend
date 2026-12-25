// Read-only: prints table structure (no rows, no passwords) so it is safe to share.
import "dotenv/config";
import pg from "pg";

const url = process.env.DATABASE_URL;
const client = new pg.Client({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
const tables = ["students", "cohort_dues", "student_level_dues", "student_dues", "dues_catalog", "payment_claims"];

await client.connect();
await client.query("SET default_transaction_read_only = on");
for (const t of tables) {
  const cols = await client.query(
    `SELECT column_name, udt_name, is_nullable, column_default FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [t]);
  console.log(`\n=== ${t} ${cols.rowCount ? "" : "(does not exist)"}`);
  for (const c of cols.rows)
    console.log(`  ${c.column_name}: ${c.udt_name}${c.is_nullable === "NO" ? " NOT NULL" : ""}${c.column_default ? " DEFAULT " + c.column_default : ""}`);
  if (!cols.rowCount) continue;
  const rules = await client.query(
    `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = to_regclass($1)
     UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = $2`, [`public.${t}`, t]);
  for (const r of rules.rows) console.log(`  * ${r.d}`);
}
await client.end();
