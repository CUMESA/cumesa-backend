// What happens after approval. An approved budget is not money spent: each step is recorded separately.
import crypto from "crypto";
import { audit } from "./payments.js";
import { sendMail, financeAddress } from "./mail.js";

const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "");
const toKobo = (v) => Math.round(Number(v) * 100);

export function registerMoney(app, { pool, signedIn, safely, refuse, account }) {
  const find = async (req, id) => {
    const b = (await pool.query("SELECT * FROM budgets WHERE id = $1", [Number(id)])).rows[0];
    if (!b || (req.who.role === "exec" && b.position !== req.who.position)) throw refuse("Budget not found.", 404);
    return b;
  };
  const note = (req, b, action, amount) => audit(pool, "finance", req.who.name, `budget_${action}`, b.id, { activity: b.activity, amount: amount ? `NGN ${(amount / 100).toLocaleString("en-NG")}` : "" });

  app.post("/api/budgets/:id/money", signedIn, safely(async (req, res) => {
    if (req.who.role !== "fin") throw refuse("Only the Financial Secretary records money.", 403);
    const b = await find(req, req.params.id);
    const { action, date } = req.body || {};
    const amount = toKobo(req.body?.amount);
    if (b.status !== "approved") throw refuse("Both approvals are needed first.");
    if (action === "release") {
      if (b.closed) throw refuse("This budget is closed.");
      if (!isDate(date) || !(amount > 0)) throw refuse("Enter the date and amount.", 400);
    }
    if (action === "release") {
      await pool.query("INSERT INTO budget_releases (budget_id, released_on, approved_kobo, released_kobo) VALUES ($1,$2,$3,$4)", [b.id, date, amount, amount]);
      await pool.query("UPDATE budgets SET updated_at=NOW() WHERE id=$1", [b.id]);
      const owner = await account(b.position);
      sendMail(owner?.email, "Funds have been received for your budget", `Dear ${owner?.name},\n\nFunds have been received for your budget. Kindly keep every receipt and upload it to the portal as you spend.\n\nActivity: ${b.activity}\nAmount received: NGN ${(amount / 100).toLocaleString("en-NG")}`);
    } else if (action === "close" || action === "reopen") await pool.query("UPDATE budgets SET closed=$2, updated_at=NOW() WHERE id=$1", [b.id, action === "close"]);
    else throw refuse("Unknown action.", 400);
    await note(req, b, action, action === "release" ? amount : 0);
    res.json({ ok: true });
  }));

  app.post("/api/budgets/:id/expenses", signedIn, safely(async (req, res) => {
    if (req.who.role === "president") throw refuse("The President can view but not add spending.", 403);
    const b = await find(req, req.params.id);
    const amount = toKobo(req.body?.amount);
    const description = String(req.body?.description || "").trim().slice(0, 200);
    const file = String(req.body?.file || "").match(/^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,(.+)$/);
    if (b.closed) throw refuse("This budget is closed.");
    if (!(await pool.query("SELECT 1 FROM budget_releases WHERE budget_id=$1", [b.id])).rowCount) throw refuse("No funds have been released yet.");
    if (!description || !(amount > 0) || !isDate(req.body?.date) || !file) throw refuse("Enter the date, what was bought, the amount and a receipt.", 400);
    const key = `budget-${crypto.randomBytes(12).toString("hex")}`;
    await pool.query("INSERT INTO receipt_files (key, mime, data) VALUES ($1,$2,$3)", [key, file[1], Buffer.from(file[2], "base64")]);
    await pool.query("INSERT INTO budget_expenses (budget_id, spent_on, description, kobo, file_key, confirmed, added_by) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [b.id, req.body.date, description, amount, key, req.who.role === "fin", req.who.name]);
    await pool.query("UPDATE budgets SET updated_at=NOW() WHERE id=$1", [b.id]);
    await note(req, b, "expense", amount);
    if (req.who.role === "exec") sendMail(await financeAddress(pool), "A spending receipt is awaiting confirmation", `Dear Financial Secretary,\n\nA new spending receipt has been uploaded and is awaiting your confirmation.\n\nDepartment: ${b.position}\nActivity: ${b.activity}`);
    res.json({ ok: true });
  }));

  // Confirm a receipt, or remove a wrong release or expense. Removals stay in History.
  app.post("/api/budgets/:id/entry", signedIn, safely(async (req, res) => {
    if (req.who.role !== "fin") throw refuse("Only the Financial Secretary can do that.", 403);
    const b = await find(req, req.params.id);
    const table = req.body?.type === "release" ? "budget_releases" : "budget_expenses";
    const confirm = req.body?.action === "confirm" && table === "budget_expenses";
    const column = table === "budget_releases" ? "released_kobo" : "kobo";
    const row = (await pool.query(`${confirm ? `UPDATE ${table} SET confirmed = TRUE` : `DELETE FROM ${table}`} WHERE id=$1 AND budget_id=$2 RETURNING ${column} AS kobo`, [Number(req.body?.entry), b.id])).rows[0];
    if (!row) throw refuse("That entry no longer exists.");
    await note(req, b, confirm ? "confirmed" : "removed", Number(row.kobo));
    res.json({ ok: true });
  }));

  app.get("/api/budgets/files/:key", signedIn, safely(async (req, res) => {
    const owner = (await pool.query("SELECT budget_id FROM budget_expenses WHERE file_key=$1", [req.params.key])).rows[0];
    if (!owner) throw refuse("Receipt not found.", 404);
    await find(req, owner.budget_id);
    const file = (await pool.query("SELECT mime, data FROM receipt_files WHERE key=$1", [req.params.key])).rows[0];
    res.set("X-Content-Type-Options", "nosniff").type(file.mime).send(file.data);
  }));
}
