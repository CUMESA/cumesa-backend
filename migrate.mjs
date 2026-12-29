import "dotenv/config";
import fs from "fs";
import pg from "pg";

if (!process.argv.includes("--backup-done")) {
  console.error('Back up first:  pg_dump "<database url>" -Fc -f backup.dump\nThen run:  node migrate.mjs --backup-done');
  process.exit(1);
}
const url = process.env.DATABASE_URL;
const client = new pg.Client({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
await client.connect();
try {
  await client.query("BEGIN");
  const dir = new URL("./migrations/", import.meta.url);
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort())
    await client.query(fs.readFileSync(new URL(file, dir), "utf8"));
  await client.query("COMMIT");
  console.log("Migration applied.");
} catch (err) {
  await client.query("ROLLBACK");
  console.error("Nothing changed:", err.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
