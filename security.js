import crypto from "crypto";

const WINDOW = 15 * 60000;
const tries = new Map();

// 5 failures per name, or 300 per network (students share campus Wi-Fi), pause sign-in for 15 minutes. Counted on arrival so parallel guesses can't slip through.
export function limitAttempts(req, res, next) {
  const now = Date.now();
  if (tries.size > 5000) for (const [k, v] of tries) if (v.until < now) tries.delete(k);
  const name = String(req.body?.username || req.body?.reg_no || req.financeSession?.actor || req.studentSession?.studentId || "").trim().toLowerCase().slice(0, 80);
  const keys = [[`${req.ip}|${name}`, 5], [req.ip, 300]].map(([key, max]) => {
    let entry = tries.get(key);
    if (!entry || entry.until < now) tries.set(key, (entry = { count: 0, until: now + WINDOW }));
    return { key, max, entry };
  });
  const full = keys.find((k) => k.entry.count >= k.max);
  if (full) return res.status(429).json({ error: `Too many failed attempts. Try again in ${Math.ceil((full.entry.until - now) / 60000)} minutes.` });
  keys.forEach((k) => k.entry.count++);
  res.on("finish", () => {
    if (res.statusCode < 400) tries.delete(keys[0].key);
    if (res.statusCode < 400 || res.statusCode >= 500) keys[1].entry.count--;
  });
  next();
}

export const hash = (passcode, salt = crypto.randomBytes(16).toString("hex")) =>
  `scrypt$${salt}$${crypto.scryptSync(passcode, salt, 64).toString("hex")}`;
export const same = (a, b) => {
  const x = crypto.createHash("sha256").update(a).digest();
  return crypto.timingSafeEqual(x, crypto.createHash("sha256").update(b).digest());
};

// The login changed inside the portal wins. Until then the one in .env applies.
export async function financeLogin(pool, envUser, envPasscode) {
  const exists = (await pool.query("SELECT to_regclass('public.finance_users') IS NOT NULL AS x")).rows[0].x;
  const row = exists && (await pool.query("SELECT id, email, password_hash FROM finance_users WHERE is_active AND password_hash LIKE 'scrypt$%' ORDER BY created_at DESC LIMIT 1")).rows[0];
  const username = row ? row.email : envUser;
  return {
    id: row?.id,
    exists,
    username,
    configured: Boolean(row || envPasscode),
    // Sessions carry this, so changing the login signs everyone else out
    stamp: crypto.createHash("sha256").update(row ? row.password_hash : `env:${envUser}:${envPasscode}`).digest("hex").slice(0, 16),
    matches(name, passcode) {
      const passOk = row ? same(hash(passcode, row.password_hash.split("$")[1]), row.password_hash) : Boolean(envPasscode) && same(passcode, envPasscode);
      return same(name.toLowerCase(), username.toLowerCase()) && passOk;
    },
  };
}

// finance_users has no username column, so the sign-in name is kept in "email"
export async function saveFinanceLogin(pool, id, username, passcode) {
  if (id) await pool.query("UPDATE finance_users SET email=$2, password_hash=$3 WHERE id=$1", [id, username, hash(passcode)]);
  else await pool.query("INSERT INTO finance_users (email, password_hash, role) VALUES ($1,$2,'treasurer')", [username, hash(passcode)]);
}
