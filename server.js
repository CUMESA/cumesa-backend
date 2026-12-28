import "dotenv/config";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import express from "express";
import cors from "cors";
import multer from "multer";
import pg from "pg";
import { registerPayments, audit, lockDue, dueEvidence } from "./payments.js";
import { limitAttempts, financeLogin, saveFinanceLogin } from "./security.js";
import { registerAccounts, passwordStamp } from "./accounts.js";
import { registerMail, financeAddress } from "./mail.js";
import { registerOverview } from "./overview.js";
import { registerRoster } from "./roster.js";
import { registerSessions } from "./sessions.js";
import { registerCorrections } from "./corrections.js";
import { registerHistory } from "./history.js";
import { registerBudgets } from "./budgets.js";
import { registerAssistance, restricted, findApproval, useApproval } from "./assistance.js";

const { Pool } = pg;

const app = express();
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT || 4000);
const HOST = process.env.HOST || "0.0.0.0";
const NODE_ENV = process.env.NODE_ENV || "development";
const IS_PROD = NODE_ENV === "production";
const DATABASE_URL = process.env.DATABASE_URL;
const FRONTEND_ORIGIN =
  process.env.FRONTEND_ORIGIN ||
  "http://127.0.0.1:5500,http://localhost:5500,http://localhost:51953,http://127.0.0.1:51953";

const candidateFrontendDirs = [
  process.env.FRONTEND_DIR ? path.resolve(process.env.FRONTEND_DIR) : null,
  path.resolve(process.cwd(), "public"),
  path.resolve(process.cwd(), "..", "cumesa-frontend"),
  path.resolve(process.cwd(), "..", "frontend"),
  process.cwd(),
].filter(Boolean);

const FRONTEND_DIR =
  candidateFrontendDirs.find((dir) =>
    fs.existsSync(path.join(dir, "index.html"))
  ) || null;

const SESSION_SECRET = process.env.SESSION_SECRET || "";
const FINANCE_USER = (process.env.FINANCE_USER || "cumesa_treasurer").trim();
const FINANCE_PASSCODE = process.env.FINANCE_PASSCODE || "";
const FINANCE_SESSION_SECRET = process.env.FINANCE_SESSION_SECRET || "";

if (!DATABASE_URL) {
  console.error("Missing DATABASE_URL in .env");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl:
    DATABASE_URL.includes("localhost") || DATABASE_URL.includes("127.0.0.1")
      ? false
      : { rejectUnauthorized: false },
});
// Hosted databases close idle connections. Without this handler, that stops the whole server.
pool.on("error", (err) => console.error("Database connection dropped (will reconnect):", err.message));

const RECEIPTS_DIR = path.resolve(process.cwd(), "uploads", "receipts");
fs.mkdirSync(RECEIPTS_DIR, { recursive: true });

const STUDENT_COOKIE = "cumesa_session";
const FINANCE_COOKIE = "cumesa_finance_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const IDLE_TTL_MS = 5 * 60 * 1000;

const defaultLocalOrigins = [
  "http://127.0.0.1:5500",
  "http://localhost:5500",
  "http://127.0.0.1:51953",
  "http://localhost:51953",
];

const allowedOrigins = new Set([
  ...defaultLocalOrigins,
  ...FRONTEND_ORIGIN.split(",")
    .map((s) => s.trim())
    .filter(Boolean),
]);

const lanOriginPattern =
  /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+)(:\d+)?$/;

app.use(
  cors({
    origin(origin, cb) {
      if (!origin || allowedOrigins.has(origin) || lanOriginPattern.test(origin)) {
        return cb(null, true);
      }
      return cb(new Error("Origin not allowed by CORS"));
    },
    credentials: true,
  })
);

// Open portals ask this to learn when to reload their lists. It never touches the database.
let changedAt = Date.now();
app.use((req, res, next) => {
  res.on("finish", () => {
    if (req.method === "POST" && res.statusCode < 400 && !req.originalUrl.includes("/auth/")) changedAt = Date.now();
  });
  next();
});
app.get("/api/changes", (_req, res) => res.set("Cache-Control", "no-store").json({ at: changedAt }));

registerPayments(app, { pool, requireStudentAuth, requireFinanceAuth, getStudentRecord, updateStudentDueStatus });

app.use(express.json({ limit: "2mb" }));
app.use(["/api/auth/login", "/api/finance/auth/login"], limitAttempts);
registerMail(app, {
  pool, requireStudentAuth, envUser: FINANCE_USER, envPasscode: FINANCE_PASSCODE,
  issueSession: (req, res, studentId, v) =>
    setSessionCookie(req, res, STUDENT_COOKIE, signToken({ role: "student", studentId, v, lastSeen: Date.now(), exp: Date.now() + SESSION_TTL_MS }, SESSION_SECRET)),
});
registerAccounts(app, {
  pool, requireStudentAuth, requireFinanceAuth,
  issueSession: (req, res, studentId, v) =>
    setSessionCookie(req, res, STUDENT_COOKIE, signToken({ role: "student", studentId, v, lastSeen: Date.now(), exp: Date.now() + SESSION_TTL_MS }, SESSION_SECRET)),
});
registerSessions(app, { pool, requireFinanceAuth, envUser: FINANCE_USER, envPasscode: FINANCE_PASSCODE });
registerCorrections(app, { pool, requireFinanceAuth, envUser: FINANCE_USER, envPasscode: FINANCE_PASSCODE });
registerHistory(app, { pool, requireFinanceAuth });
const budgetSignIn = registerBudgets(app, {
  pool, requireFinanceAuth,
  session: {
    read: (req) => {
      const found = verifyToken(parseCookies(req).cumesa_budget, FINANCE_SESSION_SECRET + "budget");
      return found && !isIdleExpired(found) ? found : null;
    },
    start: (req, res, data) => {
      clearSessionCookie(req, res, FINANCE_COOKIE);
      setSessionCookie(req, res, "cumesa_budget", signToken({ ...data, lastSeen: Date.now(), exp: Date.now() + SESSION_TTL_MS }, FINANCE_SESSION_SECRET + "budget"));
    },
    end: (req, res) => clearSessionCookie(req, res, "cumesa_budget"),
  },
});
registerRoster(app, { pool, requireFinanceAuth });
registerOverview(app, { pool, requireFinanceAuth });
registerAssistance(app, { pool, requireStudentAuth, requireFinanceAuth, getStudentRecord });

if (FRONTEND_DIR) {
  app.use(express.static(FRONTEND_DIR));
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function signToken(payloadObj, secret) {
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifyToken(token, secret) {
  if (!token || !secret || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");

  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data || typeof data.exp !== "number" || Date.now() > data.exp) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function isHttpsRequest(req) {
  const forwardedProto = String(req?.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return Boolean(req?.secure || forwardedProto === "https");
}

function setSessionCookie(req, res, name, token) {
  res.cookie(name, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: IS_PROD && isHttpsRequest(req),
    path: "/",
  });
}

function clearSessionCookie(req, res, name) {
  res.clearCookie(name, {
    httpOnly: true,
    sameSite: "lax",
    secure: IS_PROD && isHttpsRequest(req),
    path: "/",
  });
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""));
  const bufB = Buffer.from(String(b || ""));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isIdleExpired(session) {
  const lastSeen = Number(session?.lastSeen ?? 0);
  return !lastSeen || Date.now() - lastSeen > IDLE_TTL_MS;
}

function refreshSession(req, res, cookieName, secret, session) {
  const updated = { ...session, lastSeen: Date.now() };
  setSessionCookie(req, res, cookieName, signToken(updated, secret));
  return updated;
}

async function requireStudentAuth(req, res, next) {
  if (!SESSION_SECRET) {
    return res.status(503).json({ error: "SESSION_SECRET is not configured." });
  }
  const cookies = parseCookies(req);
  const session = verifyToken(cookies[STUDENT_COOKIE], SESSION_SECRET);
  if (!session || session.role !== "student" || !session.studentId) {
    return res.status(401).json({ error: "Student authentication required." });
  }
  if (isIdleExpired(session)) {
    clearSessionCookie(req, res, STUDENT_COOKIE);
    return res.status(401).json({ error: "Session timed out due to inactivity." });
  }
  req.studentSession = refreshSession(
    req,
    res,
    STUDENT_COOKIE,
    SESSION_SECRET,
    session
  );
  if (req.path.startsWith("/api/account")) return next();
  try {
    const stamp = await passwordStamp(pool, session.studentId);
    if (!stamp || session.v !== stamp) return res.status(401).json({ error: "Please sign in with your password." });
  } catch (err) {
    console.error("Student session check failed:", err.message);
    return res.status(500).json({ error: "Couldn’t check your session. Try again." });
  }
  return next();
}

async function requireFinanceAuth(req, res, next) {
  if (!FINANCE_SESSION_SECRET) {
    return res.status(503).json({ error: "FINANCE_SESSION_SECRET is not configured." });
  }
  const cookies = parseCookies(req);
  const session = verifyToken(cookies[FINANCE_COOKIE], FINANCE_SESSION_SECRET);
  if (!session || session.role !== "finance" || !session.actor) {
    return res.status(401).json({ error: "Finance authentication required." });
  }
  if (isIdleExpired(session)) {
    clearSessionCookie(req, res, FINANCE_COOKIE);
    return res.status(401).json({ error: "Finance session timed out due to inactivity." });
  }
  try {
    if (session.v !== (await financeLogin(pool, FINANCE_USER, FINANCE_PASSCODE)).stamp)
      return res.status(401).json({ error: "Please sign in again." });
  } catch (err) {
    console.error("Finance session check failed:", err.message);
    return res.status(500).json({ error: "Couldn’t check your session. Try again." });
  }
  req.financeSession = refreshSession(
    req,
    res,
    FINANCE_COOKIE,
    FINANCE_SESSION_SECRET,
    session
  );
  return next();
}

async function relationExists(clientOrPool, tableName) {
  const res = await clientOrPool.query(
    `SELECT to_regclass($1) IS NOT NULL AS exists`,
    [`public.${tableName}`]
  );
  return Boolean(res.rows[0]?.exists);
}

async function getColumns(clientOrPool, tableName) {
  const res = await clientOrPool.query(
    `
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = $1
    `,
    [tableName]
  );
  return new Set(res.rows.map((r) => r.column_name));
}

function amountToWordsNaira(amount) {
  const n = Math.round(Number(amount || 0));
  const map = {
    5000: "Five thousand naira only",
    5500: "Five thousand five hundred naira only",
    6000: "Six thousand naira only",
    7000: "Seven thousand naira only",
    8000: "Eight thousand naira only",
    9000: "Nine thousand naira only",
  };
  if (map[n]) return map[n];
  return `${n.toLocaleString("en-NG")} naira only`;
}

function normalizeDueStatus(rawStatus) {
  const s = String(rawStatus || "not_paid").trim().toLowerCase();
  if (s === "paid" || s === "verified") return "paid";
  if (
    s === "pending" ||
    s === "pending_confirmation" ||
    s === "pending_verification"
  ) {
    return "pending_confirmation";
  }
  return "not_paid";
}

function parseDueLevelFromId(dueId) {
  const raw = String(dueId || "").trim();
  const match = raw.match(/^(?:level-)?(100|200|300|400|500)$/i);
  return match ? Number(match[1]) : null;
}

async function getStudentRecord(clientOrPool, studentId) {
  const cols = await getColumns(clientOrPool, "students");
  const selectCols = ["id", "full_name", "matric_no", "current_level"].filter((c) =>
    cols.has(c)
  );
  if (cols.has("reg_no")) selectCols.push("reg_no");
  if (cols.has("program")) selectCols.push("program");

  const res = await clientOrPool.query(
    `SELECT ${selectCols.join(", ")} FROM students WHERE id = $1 LIMIT 1`,
    [studentId]
  );
  return res.rows[0] || null;
}

async function resolveStudentDueRow(client, studentId, dueOrCatalogId, { forUpdate = false } = {}) {
  const cols = await getColumns(client, "student_dues");
  const hasCatalogId = cols.has("catalog_id");
  const hasDueId = cols.has("due_id");

  const matchClauses = ["id::text = $2"];
  if (hasCatalogId) matchClauses.push("catalog_id::text = $2");
  if (hasDueId) matchClauses.push("due_id::text = $2");

  const selectCols = ["id", "status"];
  if (hasCatalogId) selectCols.push("catalog_id");
  if (hasDueId) selectCols.push("due_id");

  const lockSql = forUpdate ? "FOR UPDATE" : "";
  const res = await client.query(
    `
    SELECT ${selectCols.join(", ")}
    FROM student_dues
    WHERE student_id = $1 AND (${matchClauses.join(" OR ")})
    ORDER BY CASE WHEN id::text = $2 THEN 0 ELSE 1 END
    LIMIT 1
    ${lockSql}
    `,
    [studentId, String(dueOrCatalogId)]
  );
  return res.rows[0] || null;
}

async function updateStudentDueStatus(client, studentId, dueOrCatalogId, nextStatus) {
  let normalized = normalizeDueStatus(nextStatus);
  let dueLevel = parseDueLevelFromId(dueOrCatalogId);
  const hasStudentDues = await relationExists(client, "student_dues");
  if (!dueLevel && hasStudentDues) {
    const row = await client.query("SELECT level FROM student_dues WHERE student_id = $1 AND id::text = $2", [studentId, String(dueOrCatalogId)]);
    dueLevel = Number(row.rows[0]?.level) || null;
  }
  // A rejection must not hide another verified or pending payment for the same due
  if (normalized !== "paid" && dueLevel) {
    const other = await dueEvidence(client, studentId, dueLevel);
    if (other) normalized = other === "paid" ? "paid" : "pending_confirmation";
  }

  if (await relationExists(client, "student_level_dues")) {
    const student = await getStudentRecord(client, studentId);
    const regNo = String(student?.reg_no || "").trim().toUpperCase();
    if (regNo && dueLevel) {
      await client.query(
        `
        INSERT INTO student_level_dues (reg_no, due_level, status, updated_at)
        VALUES ($1, $2, $3, NOW())
        ON CONFLICT (reg_no, due_level)
        DO UPDATE SET status = EXCLUDED.status, updated_at = NOW()
        WHERE LOWER(student_level_dues.status) NOT IN ('paid', 'verified')
        `,
        [regNo, dueLevel, normalized]
      );
    }
  }

  if (!(await relationExists(client, "student_dues"))) return;

  const cols = await getColumns(client, "student_dues");
  const hasCatalogId = cols.has("catalog_id");
  const hasDueId = cols.has("due_id");
  const hasUpdatedAt = cols.has("updated_at");

  const matchClauses = ["id::text = $3"];
  if (cols.has("code") && dueLevel) matchClauses.push(`code = 'level-${Number(dueLevel)}'`);
  if (hasCatalogId) matchClauses.push("catalog_id::text = $3");
  if (hasDueId) matchClauses.push("due_id::text = $3");

  const setSql = hasUpdatedAt
    ? "status = $1, updated_at = NOW()"
    : "status = $1";

  await client.query(
    `
    UPDATE student_dues
    SET ${setSql}
    WHERE student_id = $2 AND (${matchClauses.join(" OR ")})
      AND LOWER(COALESCE(status, '')) NOT IN ('paid', 'verified', 'waived')
    `,
    // student_dues uses its own status words
    [{ paid: "paid", pending_confirmation: "pending", not_paid: "unpaid" }[normalized], studentId, String(dueOrCatalogId)]
  );
}

const receiptUpload = multer({
  storage: multer.diskStorage({
    destination(_req, _file, cb) {
      cb(null, RECEIPTS_DIR);
    },
    filename(_req, file, cb) {
      const ext = path.extname(file.originalname || "").toLowerCase();
      const safeExt = [".pdf", ".png", ".jpg", ".jpeg", ".webp"].includes(ext)
        ? ext
        : ".bin";
      cb(null, `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${safeExt}`);
    },
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter(_req, file, cb) {
    const allowed = new Set([
      "application/pdf",
      "image/png",
      "image/jpeg",
      "image/webp",
    ]);
    if (allowed.has(file.mimetype)) return cb(null, true);
    return cb(new Error("Only PDF, PNG, JPG, or WEBP receipts are allowed."));
  },
});

// Removes the temporary upload once it is in the database, or when the claim is refused
function discardTempReceipt(req, res, next) {
  res.on("finish", () => {
    if (req.file && (req.receiptStored || res.statusCode >= 400)) fs.unlink(req.file.path, () => {});
  });
  next();
}

const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
});

function parseCsvRows(csvText) {
  const lines = String(csvText || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) return [];

  const splitLine = (line) => {
    const out = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === "," && !inQuotes) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const headers = splitLine(lines[0]).map((h) =>
    h.toLowerCase().replace(/\s+/g, "_")
  );
  const refIdx = headers.findIndex((h) =>
    ["reference", "ref", "payment_ref", "session_id", "narration"].includes(h)
  );
  const amtIdx = headers.findIndex((h) =>
    ["amount", "amount_naira", "credit", "deposit"].includes(h)
  );

  if (refIdx === -1 || amtIdx === -1) {
    throw new Error("CSV must include reference/ref and amount columns.");
  }

  return lines.slice(1).map((line, idx) => {
    const cols = splitLine(line);
    const rawRef = String(cols[refIdx] || "").trim();
    const rawAmt = Number(String(cols[amtIdx] || "").replace(/[₦,\s]/g, ""));
    const amountKobo = Number.isFinite(rawAmt) ? Math.round(rawAmt * 100) : NaN;
    return {
      row: idx + 2,
      payment_ref: rawRef,
      amount_kobo: amountKobo,
      amount: Number.isFinite(rawAmt) ? rawAmt : null,
    };
  });
}

app.get("/finance", (_req, res) => {
  if (!FRONTEND_DIR) return res.status(404).end();
  const financePath = path.join(FRONTEND_DIR, "finance.html");
  if (!fs.existsSync(financePath)) return res.status(404).end();
  return res.sendFile(financePath);
});

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    return res.json({ ok: true, service: "cumesa-backend" });
  } catch (err) {
    console.error("GET /api/health error:", err);
    return res.status(500).json({ ok: false, error: "Database unavailable." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  if (!SESSION_SECRET) {
    return res.status(503).json({ error: "SESSION_SECRET is not configured." });
  }

  const regNo = String(req.body?.reg_no || "").trim().toUpperCase();
  const matricNo = String(req.body?.matric_no || "").trim().toUpperCase();
  const legacyIdentifier = String(req.body?.identifier || "").trim().toUpperCase();

  if (!regNo && !matricNo && !legacyIdentifier) {
    return res.status(400).json({
      error: "Registration number is required (plus matric number for 200L and above).",
    });
  }

  try {
    const studentCols = await getColumns(pool, "students");
    const hasRegNo = studentCols.has("reg_no");
    const hasProgram = studentCols.has("program");

    const selectCols = [
      "id",
      "full_name",
      "matric_no",
      ...(hasRegNo ? ["reg_no"] : []),
      "current_level",
      ...(hasProgram ? ["program"] : []),
    ];

    let student = null;

    if (regNo && hasRegNo) {
      const byReg = await pool.query(
        `SELECT ${selectCols.join(", ")} FROM students WHERE UPPER(COALESCE(reg_no, '')) = $1 LIMIT 1`,
        [regNo]
      );
      student = byReg.rows[0] || null;
    } else if (matricNo) {
      const byMatric = await pool.query(
        `SELECT ${selectCols.join(", ")} FROM students WHERE UPPER(COALESCE(matric_no, '')) = $1 LIMIT 1`,
        [matricNo]
      );
      student = byMatric.rows[0] || null;
    } else if (legacyIdentifier) {
      const whereClause = hasRegNo
        ? "UPPER(COALESCE(matric_no, '')) = $1 OR UPPER(COALESCE(reg_no, '')) = $1"
        : "UPPER(COALESCE(matric_no, '')) = $1";
      const byId = await pool.query(
        `SELECT ${selectCols.join(", ")} FROM students WHERE ${whereClause} LIMIT 1`,
        [legacyIdentifier]
      );
      student = byId.rows[0] || null;
    }

    if (!student) {
      return res.status(401).json({ error: "Student record not found." });
    }

    const level = Number(student.current_level);
    const dbMatric = String(student.matric_no || "").trim().toUpperCase();
    const dbReg = hasRegNo ? String(student.reg_no || "").trim().toUpperCase() : "";

    if (level === 100) {
      if (matricNo && (!dbMatric || dbMatric !== matricNo)) {
        return res.status(401).json({ error: "Matric number does not match this student." });
      }
      if (!regNo && legacyIdentifier && dbMatric !== legacyIdentifier && dbReg !== legacyIdentifier) {
        return res.status(401).json({ error: "Student record not found." });
      }
    } else {
      if (!regNo || !matricNo) {
        return res.status(400).json({
          error: "Both registration number and matric number are required for 200L and above.",
        });
      }
      if (!dbReg || dbReg !== regNo || !dbMatric || dbMatric !== matricNo) {
        return res.status(401).json({
          error: "Registration number and matric number do not match a student record.",
        });
      }
    }

    const now = Date.now();
    const token = signToken(
      {
        role: "student",
        studentId: student.id,
        matricNo: student.matric_no || null,
        regNo: student.reg_no || null,
        lastSeen: now,
        exp: now + SESSION_TTL_MS,
      },
      SESSION_SECRET
    );
    setSessionCookie(req, res, STUDENT_COOKIE, token);
    return res.json({ student });
  } catch (err) {
    console.error("POST /api/auth/login error:", err);
    return res.status(500).json({ error: "Failed to sign in." });
  }
});

app.post("/api/auth/logout", (req, res) => {
  clearSessionCookie(req, res, STUDENT_COOKIE);
  return res.json({ ok: true });
});

app.get("/api/auth/me", requireStudentAuth, async (req, res) => {
  try {
    const student = await getStudentRecord(pool, req.studentSession.studentId);
    if (!student) {
      return res.status(401).json({ error: "Student session invalid." });
    }
    return res.json({ student });
  } catch (err) {
    console.error("GET /api/auth/me error:", err);
    return res.status(500).json({ error: "Failed to verify student session." });
  }
});

app.get("/api/claims", requireStudentAuth, async (req, res) => {
  try {
    const hasClaims = await relationExists(pool, "payment_claims");
    if (!hasClaims) {
      return res.json({ claims: [] });
    }

    const claimCols = await getColumns(pool, "payment_claims");
    const selectParts = ["id"];
    if (claimCols.has("due_id")) selectParts.push("due_id");
    if (claimCols.has("payment_ref")) selectParts.push("payment_ref");
    if (claimCols.has("account_name")) selectParts.push("account_name");
    if (claimCols.has("amount_kobo")) {
      selectParts.push("amount_kobo, (amount_kobo::numeric / 100) AS amount");
    } else if (claimCols.has("amount")) {
      selectParts.push("amount");
    }
    if (claimCols.has("status")) selectParts.push("status");
    if (claimCols.has("verified_by")) selectParts.push("verified_by");
    if (claimCols.has("verified_at")) selectParts.push("verified_at");
    if (claimCols.has("rejection_reason")) selectParts.push("rejection_reason");

    if (claimCols.has("submitted_at") && !claimCols.has("created_at")) selectParts.push("submitted_at AS created_at");
    else if (claimCols.has("created_at")) selectParts.push("created_at");
    if (await relationExists(pool, "audit_logs")) selectParts.push("(SELECT MAX(a.created_at) FROM audit_logs a WHERE a.target_type = 'payment_claim' AND a.target_id = payment_claims.id::text AND a.action IN ('claim_approved','claim_approved_csv','claim_rejected','claim_approval_reversed')) AS decided_at");

    const orderCol = claimCols.has("created_at")
      ? "created_at"
      : claimCols.has("submitted_at")
      ? "submitted_at"
      : "id";

    const result = await pool.query(
      `
      SELECT ${selectParts.join(", ")}
      FROM payment_claims
      WHERE student_id = $1
      ORDER BY ${orderCol} DESC
      `,
      [req.studentSession.studentId]
    );
    return res.json({ claims: result.rows });
  } catch (err) {
    console.error("GET /api/claims error:", err);
    return res.status(500).json({ error: "Failed to load claims." });
  }
});

app.get("/api/dues", requireStudentAuth, async (req, res) => {
  try {
    const student = await getStudentRecord(pool, req.studentSession.studentId);
    if (!student) {
      return res.status(401).json({ error: "Student session invalid." });
    }

    const currentLevel = Number(student.current_level || 100);
    const program = student.program ?? null;
    const regNo = String(student.reg_no || "").trim().toUpperCase();

    const hasCohortDues = await relationExists(pool, "cohort_dues");
    if (hasCohortDues) {
      const hasStudentLevelDues = await relationExists(pool, "student_level_dues");
      const statusMap = new Map();

      if (hasStudentLevelDues && regNo) {
        const stRes = await pool.query(
          `SELECT due_level, status FROM student_level_dues WHERE UPPER(reg_no) = $1`,
          [regNo]
        );
        for (const r of stRes.rows) {
          statusMap.set(Number(r.due_level), normalizeDueStatus(r.status));
        }
      }

      const cdRes = await pool.query(
        `
        SELECT entry_level, due_level, session_label, amount_ngn, amount_words
        FROM student_amounts
        WHERE student_id = $1
        ORDER BY due_level ASC
        `,
        [student.id]
      );

      for (const r of cdRes.rows) {
        const level = Number(r.due_level);
        const proof = await dueEvidence(pool, student.id, level);
        if (proof === "paid") statusMap.set(level, "paid");
        else if (proof && statusMap.get(level) !== "paid") statusMap.set(level, "pending_confirmation");
        // "Pending" with no claim behind it came from the old spreadsheet: the student may still claim
        else if (!proof && statusMap.get(level) === "pending_confirmation") statusMap.set(level, "awaiting_confirmation");
      }

      const dues = cdRes.rows.map((row) => {
        const dueLevel = Number(row.due_level);
        const amount = Number(row.amount_ngn);
        const words = String(row.amount_words || amountToWordsNaira(amount));
        const status = statusMap.get(dueLevel) || "not_paid";

        return {
          id: `level-${dueLevel}`,
          due_id: `level-${dueLevel}`,
          due_code: `${dueLevel}L`,
          due_title: `The course dues for ${dueLevel} level is ${words}`,
          level: dueLevel,
          session_label: row.session_label,
          is_extra_year: false,
          status,
          amount,
          amount_kobo: Math.round(amount * 100),
          updated_at: null,
        };
      });

      return res.json({ dues, current_level: currentLevel, program });
    }

    const hasStudentDues = await relationExists(pool, "student_dues");
    if (!hasStudentDues) {
      return res.json({ dues: [], current_level: currentLevel, program });
    }

    const cols = await getColumns(pool, "student_dues");
    const selectParts = [
      "id",
      cols.has("catalog_id") ? "COALESCE(catalog_id, id) AS due_id" : "id AS due_id",
      cols.has("code") ? "code AS due_code" : "NULL::text AS due_code",
      cols.has("label") ? "label AS due_title" : "code AS due_title",
      cols.has("level") ? "level" : "NULL::int AS level",
      cols.has("is_extra_year") ? "is_extra_year" : "false AS is_extra_year",
      cols.has("status") ? "status" : "'not_paid' AS status",
      cols.has("updated_at") ? "updated_at" : "NULL::timestamptz AS updated_at",
    ];

    if (cols.has("amount_kobo")) {
      selectParts.push("amount_kobo, (amount_kobo::numeric / 100) AS amount");
    } else if (cols.has("amount")) {
      selectParts.push("amount");
    } else {
      selectParts.push("0::numeric AS amount");
    }

    const whereLevelSql = cols.has("level") ? " AND COALESCE(level, 100) <= $2" : "";
    const params = cols.has("level")
      ? [req.studentSession.studentId, currentLevel]
      : [req.studentSession.studentId];

    const result = await pool.query(
      `
      SELECT ${selectParts.join(", ")}
      FROM student_dues
      WHERE student_id = $1${whereLevelSql}
      ORDER BY level ASC NULLS LAST, id ASC
      `,
      params
    );

    const dues = result.rows.map((r) => {
      const lvl = Number(r.level || currentLevel);
      const amt = Number(r.amount || 0);
      return {
        ...r,
        status: normalizeDueStatus(r.status),
        due_title: `The course dues for ${lvl} level is ${amountToWordsNaira(amt)}`,
      };
    });

    return res.json({ dues, current_level: currentLevel, program });
  } catch (err) {
    console.error("GET /api/dues error:", err);
    return res.status(500).json({ error: "Failed to load dues." });
  }
});

app.post(
  "/api/claims",
  requireStudentAuth,
  (req, res, next) => {
    receiptUpload.single("receipt")(req, res, (err) => {
      if (!err) return next();
      if (err.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: "That file is too large. The limit is 2 MB." });
      return res.status(400).json({ error: err.message || "Invalid receipt upload." });
    });
  },
  discardTempReceipt,
  async (req, res) => {
    const dueId = String(req.body?.due_id || "").trim();
    const paymentRef = String(req.body?.payment_ref || "").trim();
    const accountName = String(req.body?.account_name || "").trim();
    const amountRaw = Number(String(req.body?.amount || "").replace(/[₦,\s]/g, ""));
    const amountKobo = Number.isFinite(amountRaw) ? Math.round(amountRaw * 100) : NaN;

    if (
      !dueId ||
      !paymentRef ||
      !accountName ||
      !Number.isInteger(amountKobo) ||
      amountKobo <= 0
    ) {
      return res.status(400).json({
        error: "due_id, payment_ref, account_name, and valid amount are required.",
      });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const student = await getStudentRecord(client, req.studentSession.studentId);
      if (!student) {
        await client.query("ROLLBACK");
        return res.status(401).json({ error: "Student session invalid." });
      }
      const currentLevel = Number(student.current_level || 100);
      const requestedLevel = parseDueLevelFromId(dueId);

      if (requestedLevel && requestedLevel > currentLevel) {
        await client.query("ROLLBACK");
        return res.status(403).json({
          error: `You are not eligible to submit claims for ${requestedLevel} Level dues.`,
        });
      }

      const hasCohortDues = await relationExists(client, "cohort_dues");
      let persistedDueId = dueId;

      if (hasCohortDues && requestedLevel) {
        const cdRes = await client.query(
          `
          SELECT amount_ngn
          FROM student_amounts
          WHERE student_id = $1 AND due_level = $2
          LIMIT 1
          `,
          [student.id, requestedLevel]
        );
        if (!cdRes.rows[0]) {
          await client.query("ROLLBACK");
          return res.status(403).json({ error: "Due is not available for your cohort." });
        }
        persistedDueId = `level-${requestedLevel}`;

        await lockDue(client, student.id, requestedLevel);
        const listed = (await client.query("SELECT LOWER(status) AS s FROM student_level_dues WHERE UPPER(reg_no) = UPPER($1) AND due_level = $2", [student.reg_no || "", requestedLevel])).rows[0];
        const proof = await dueEvidence(client, student.id, requestedLevel);
        const online = (await relationExists(client, "payments"))
          ? (await client.query("SELECT 1 FROM payments WHERE student_id = $1 AND due_level = $2 AND status IN ('pending', 'mismatch')", [String(student.id), requestedLevel])).rowCount
          : 0;
        let refusal = null;
        if (amountKobo !== Math.round(Number(cdRes.rows[0].amount_ngn) * 100)) refusal = "The amount must match the due exactly.";
        else if (proof === "paid" || ["paid", "verified"].includes(listed?.s)) refusal = "This due is already paid.";
        else if (proof === "pending") refusal = "You already have a claim under review for this due.";
        else if (online) refusal = "An online payment for this due is still unresolved.";
        let approvalId = null;
        if (!refusal && restricted()) {
          approvalId = await findApproval(client, student.id, requestedLevel);
          if (!approvalId) refusal = "Manual claims need Finance Team approval. Use “Having trouble paying?” first.";
          else req.approvalId = approvalId;
        }
        if (refusal) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: refusal });
        }
      } else if (await relationExists(client, "student_dues")) {
        const dueRow = await resolveStudentDueRow(
          client,
          req.studentSession.studentId,
          dueId,
          { forUpdate: true }
        );
        if (!dueRow) {
          await client.query("ROLLBACK");
          return res.status(404).json({ error: "Student due not found." });
        }
        persistedDueId = dueRow.id;
      }

      // receipt_key is required by the database; empty means no receipt was attached
      const receiptKey = req.file ? path.basename(req.file.filename) : "";

      // Where payment_claims.due_id is an ID, it must point to this student's student_dues row
      const dueType = await client.query("SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payment_claims' AND column_name = 'due_id'");
      if (requestedLevel && hasCohortDues && dueType.rows[0]?.data_type === "uuid") {
        const row = await client.query(
          `INSERT INTO student_dues (student_id, code, label, level, amount_kobo)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (student_id, code) DO UPDATE SET updated_at = NOW()
           RETURNING id`,
          [student.id, `level-${requestedLevel}`, `${requestedLevel} Level course dues`, requestedLevel, amountKobo]
        );
        persistedDueId = row.rows[0].id;
      }
      const claimCols = await getColumns(client, "payment_claims");
      const returningCols = ["id", "payment_ref", "amount_kobo", "receipt_key", "status"]
        .filter((c) => claimCols.has(c))
        .concat(claimCols.has("created_at") ? ["created_at"] : []);

      // A reference is reserved while its claim is pending or verified. Rejected claims stay on record and free it.
      const used = await client.query("SELECT 1 FROM payment_claims WHERE payment_ref = $1 AND LOWER(status) <> 'rejected'", [paymentRef]);
      if (used.rowCount) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "This payment reference is already on a pending or approved claim." });
      }

      const claimRes = await client.query(
        `
        INSERT INTO payment_claims (
          student_id, due_id, payment_ref, account_name, amount_kobo, receipt_key, status
        )
        VALUES ($1, $2, $3, $4, $5, $6, 'pending')
        RETURNING ${returningCols.join(", ")}
        `,
        [req.studentSession.studentId, persistedDueId, paymentRef, accountName, amountKobo, receiptKey]
      );

      const paidOn = String(req.body?.payment_date || "");
      if (claimCols.has("paid_on") && /^\d{4}-\d{2}-\d{2}$/.test(paidOn))
        await client.query("UPDATE payment_claims SET paid_on = $2 WHERE id = $1", [claimRes.rows[0].id, paidOn]);

      await updateStudentDueStatus(
        client,
        req.studentSession.studentId,
        persistedDueId,
        "pending_confirmation"
      );
      await audit(client, "student", req.studentSession.studentId, "claim_submitted", claimRes.rows[0].id, { due: persistedDueId, amountKobo });

      const toDatabase = req.file && (await relationExists(client, "receipt_files"));
      if (toDatabase)
        await client.query("INSERT INTO receipt_files (key, mime, data) VALUES ($1, $2, $3)", [receiptKey, req.file.mimetype, fs.readFileSync(req.file.path)]);

      if (req.approvalId) await useApproval(client, req.approvalId, req.studentSession.studentId);
      await client.query("COMMIT");
      req.receiptStored = Boolean(toDatabase);
      return res.status(201).json({ claim: claimRes.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("POST /api/claims error:", err);
      if (err.code === "23505") return res.status(409).json({ error: "This payment reference has already been used." });
      return res.status(500).json({ error: "Failed to submit claim." });
    } finally {
      client.release();
    }
  }
);

function startFinanceSession(req, res, login) {
  const token = signToken({ role: "finance", actor: login.username, v: login.stamp, lastSeen: Date.now(), exp: Date.now() + SESSION_TTL_MS }, FINANCE_SESSION_SECRET);
  clearSessionCookie(req, res, "cumesa_budget");
  setSessionCookie(req, res, FINANCE_COOKIE, token);
  res.json({ officer: { username: login.username } });
}

app.post("/api/finance/auth/login", async (req, res) => {
  try {
    const login = await financeLogin(pool, FINANCE_USER, FINANCE_PASSCODE);
    if (!login.configured || !FINANCE_SESSION_SECRET) return res.status(503).json({ error: "Finance credentials are not configured." });
    if (!login.matches(String(req.body?.username || "").trim(), String(req.body?.passcode || "")))
    {
      if (await budgetSignIn(req, res)) return;
      return res.status(401).json({ error: "Invalid finance credentials." });
    }
    startFinanceSession(req, res, login);
  } catch (err) {
    console.error("Finance login error:", err.message);
    res.status(500).json({ error: "Couldn’t sign in. Try again." });
  }
});

app.get("/api/finance/auth/email", requireFinanceAuth, async (_req, res) => {
  try {
    res.json({ email: await financeAddress(pool) });
  } catch (err) {
    console.error("Read finance email error:", err.message);
    res.status(500).json({ error: "Couldn’t load the email." });
  }
});

app.post("/api/finance/auth/credentials", requireFinanceAuth, limitAttempts, async (req, res) => {
  const username = String(req.body?.newUsername || "").trim();
  const passcode = String(req.body?.newPasscode || "");
  const email = String(req.body?.newEmail || "").trim().toLowerCase();
  if (username.length < 3 || username.length > 60 || (passcode && passcode.length < 10) || !/^\S+@\S+\.\S+$/.test(email))
    return res.status(400).json({ error: "Check the username, email and passcode (10 characters or more)." });
  try {
    const login = await financeLogin(pool, FINANCE_USER, FINANCE_PASSCODE);
    const current = String(req.body?.currentPasscode || "");
    if (!login.matches(login.username, current)) return res.status(403).json({ error: "Your current passcode is wrong." });
    if (!login.exists || !(await relationExists(pool, "app_settings"))) return res.status(503).json({ error: "Run the database migration first." });
    const oldEmail = await financeAddress(pool);
    if (username !== login.username || passcode) await saveFinanceLogin(pool, login.id, username, passcode || current);
    await pool.query("INSERT INTO app_settings (key, value) VALUES ('finance_email', $1) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()", [email]);
    const moved = email !== oldEmail;
    if (moved) await audit(pool, "finance", req.financeSession.actor, "login_email_changed", username, { from: oldEmail, to: email });
    if (username !== login.username || passcode) await audit(pool, "finance", req.financeSession.actor, "login_changed", username, { quiet: moved });
    startFinanceSession(req, res, await financeLogin(pool, FINANCE_USER, FINANCE_PASSCODE));
  } catch (err) {
    console.error("Change login error:", err.message);
    res.status(err.code === "23505" ? 409 : 500).json({ error: err.code === "23505" ? "That username is taken." : "Couldn’t change the login." });
  }
});

app.post("/api/finance/auth/logout", (req, res) => {
  clearSessionCookie(req, res, FINANCE_COOKIE);
  return res.json({ ok: true });
});

app.get("/api/finance/auth/me", requireFinanceAuth, (req, res) => {
  return res.json({ officer: { username: req.financeSession.actor } });
});

app.get("/api/finance/claims", requireFinanceAuth, async (req, res) => {
  const status = String(req.query?.status || "pending").toLowerCase();
  const validStatuses = new Set(["pending", "verified", "rejected", "all"]);
  if (!validStatuses.has(status)) {
    return res.status(400).json({ error: "Invalid status filter." });
  }

  try {
    const hasClaims = await relationExists(pool, "payment_claims");
    if (!hasClaims) {
      return res.json({ claims: [], warning: "payment_claims table not found." });
    }

    const claimCols = await getColumns(pool, "payment_claims");
    const hasStudents = await relationExists(pool, "students");
    const studentCols = hasStudents ? await getColumns(pool, "students") : new Set();

    const params = [];
    let whereSql = "";
    if (status !== "all" && claimCols.has("status")) {
      params.push(status);
      whereSql = "WHERE LOWER(pc.status) = $1";
    }

    const selectParts = ["pc.id"];
    if (claimCols.has("student_id")) selectParts.push("pc.student_id");
    if (claimCols.has("paid_on")) selectParts.push("pc.paid_on::text AS paid_on");
    if (claimCols.has("due_id"))
      selectParts.push((await relationExists(pool, "student_dues"))
        ? "pc.due_id, COALESCE((SELECT 'level-' || d.level FROM student_dues d WHERE d.id::text = pc.due_id::text), pc.due_id::text) AS due_label"
        : "pc.due_id, pc.due_id::text AS due_label");
    if (claimCols.has("payment_ref")) selectParts.push("pc.payment_ref");
    if (claimCols.has("account_name")) selectParts.push("pc.account_name");
    if (claimCols.has("amount_kobo")) {
      selectParts.push("pc.amount_kobo, (pc.amount_kobo::numeric / 100) AS amount");
    } else if (claimCols.has("amount")) {
      selectParts.push("pc.amount");
    }
    if (claimCols.has("receipt_key")) selectParts.push("pc.receipt_key");
    if (claimCols.has("status")) selectParts.push("pc.status");
    if (claimCols.has("verified_by")) selectParts.push("pc.verified_by");
    if (claimCols.has("verified_at")) selectParts.push("pc.verified_at");
    if (claimCols.has("rejection_reason")) selectParts.push("pc.rejection_reason");

    const timestampCol = claimCols.has("created_at")
      ? "created_at"
      : claimCols.has("submitted_at")
      ? "submitted_at"
      : null;
    if (timestampCol) {
      selectParts.push(`pc.${timestampCol} AS created_at`);
    }
    if (await relationExists(pool, "audit_logs")) selectParts.push("(SELECT MAX(a.created_at) FROM audit_logs a WHERE a.target_type = 'payment_claim' AND a.target_id = pc.id::text AND a.action IN ('claim_approved','claim_approved_csv','claim_rejected','claim_approval_reversed')) AS decided_at");

    let joinSql = "";
    if (hasStudents && claimCols.has("student_id")) {
      joinSql = "LEFT JOIN students s ON s.id = pc.student_id";
      if (studentCols.has("full_name")) selectParts.push("s.full_name AS student_name");
      if (studentCols.has("matric_no")) selectParts.push("s.matric_no");
      if (studentCols.has("reg_no")) selectParts.push("s.reg_no");
      if (studentCols.has("current_level")) selectParts.push("s.current_level");
      if (studentCols.has("program")) selectParts.push("s.program");
    }

    const orderSql = timestampCol
      ? `ORDER BY pc.${timestampCol} DESC, pc.id DESC`
      : "ORDER BY pc.id DESC";

    const result = await pool.query(
      `
      SELECT ${selectParts.join(", ")}
      FROM payment_claims pc
      ${joinSql}
      ${whereSql}
      ${orderSql}
      `,
      params
    );
    return res.json({ claims: result.rows });
  } catch (err) {
    console.error("GET /api/finance/claims error:", err);
    return res.status(500).json({
      error: "Failed to fetch claims.",
      ...(IS_PROD ? {} : { detail: err.message, code: err.code }),
    });
  }
});

app.get("/api/finance/receipts/:filename", requireFinanceAuth, async (req, res) => {
  const raw = String(req.params.filename || "");
  const safeName = path.basename(raw);
  if (safeName !== raw || !safeName) {
    return res.status(400).json({ error: "Invalid receipt filename." });
  }

  try {
    if (await relationExists(pool, "receipt_files")) {
      const file = (await pool.query("SELECT mime, data FROM receipt_files WHERE key = $1", [safeName])).rows[0];
      if (file) return res.set("X-Content-Type-Options", "nosniff").type(file.mime).send(file.data);
    }
  } catch (err) {
    console.error("Receipt read error:", err.message);
    return res.status(500).json({ error: "Couldn’t load the receipt." });
  }

  // Receipts uploaded before database storage are still on disk
  const fullPath = path.resolve(RECEIPTS_DIR, safeName);
  if (!fullPath.startsWith(RECEIPTS_DIR + path.sep)) {
    return res.status(403).json({ error: "Access denied." });
  }

  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: "Receipt not found." });
  }

  return res.sendFile(fullPath);
});

app.post("/api/finance/claims/:id/approve", requireFinanceAuth, async (req, res) => {
  const claimId = String(req.params.id || "").trim();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const claimRes = await client.query(
      `
      SELECT id, student_id, due_id, status
      FROM payment_claims
      WHERE id = $1
      FOR UPDATE
      `,
      [claimId]
    );
    const claim = claimRes.rows[0];
    if (!claim) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Claim not found." });
    }
    if (String(claim.status || "").toLowerCase() !== "pending") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: `Claim is already ${claim.status}.` });
    }

    const updated = await client.query(
      `
      UPDATE payment_claims
      SET status = 'verified', verified_by = $2, verified_at = NOW(), rejection_reason = NULL
      WHERE id = $1
      RETURNING id, status, verified_by, verified_at
      `,
      [claim.id, req.financeSession.actor]
    );

    await updateStudentDueStatus(client, claim.student_id, claim.due_id, "paid");
    await audit(client, "finance", req.financeSession.actor, "claim_approved", claim.id);

    await client.query("COMMIT");
    return res.json({ claim: updated.rows[0] });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("POST /api/finance/claims/:id/approve error:", err);
    return res.status(500).json({ error: "Failed to approve claim." });
  } finally {
    client.release();
  }
});

app.post("/api/finance/claims/:id/reject", requireFinanceAuth, async (req, res) => {
  const claimId = String(req.params.id || "").trim();
  const reason = String(req.body?.reason || "").trim();
  if (!reason) {
    return res.status(400).json({ error: "Rejection reason is required." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const claimRes = await client.query(
      `
      SELECT id, student_id, due_id, status
      FROM payment_claims
      WHERE id = $1
      FOR UPDATE
      `,
      [claimId]
    );
    const claim = claimRes.rows[0];
    if (!claim) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Claim not found." });
    }
    if (String(claim.status || "").toLowerCase() !== "pending") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: `Claim is already ${claim.status}.` });
    }

    const updated = await client.query(
      `
      UPDATE payment_claims
      SET status = 'rejected', verified_by = $2, verified_at = NOW(), rejection_reason = $3
      WHERE id = $1
      RETURNING id, status, verified_by, verified_at, rejection_reason
      `,
      [claim.id, req.financeSession.actor, reason]
    );

    await updateStudentDueStatus(client, claim.student_id, claim.due_id, "not_paid");
    await audit(client, "finance", req.financeSession.actor, "claim_rejected", claim.id, { reason });

    await client.query("COMMIT");
    return res.json({ claim: updated.rows[0] });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("POST /api/finance/claims/:id/reject error:", err);
    return res.status(500).json({ error: "Failed to reject claim." });
  } finally {
    client.release();
  }
});

app.post(
  "/api/finance/reconcile-csv",
  requireFinanceAuth,
  (req, res, next) => {
    if (req.is("multipart/form-data")) {
      return csvUpload.single("csv")(req, res, (err) => {
        if (!err) return next();
        return res.status(400).json({ error: err.message || "Invalid CSV upload." });
      });
    }
    return next();
  },
  async (req, res) => {
    const client = await pool.connect();
    try {
      const csvText = req.file
        ? req.file.buffer.toString("utf8")
        : String(req.body?.csv_text ?? "");
      const apply =
        req.body?.apply === true ||
        String(req.body?.apply || "").toLowerCase() === "true";

      const rows = parseCsvRows(csvText);
      if (!rows.length) {
        return res.status(400).json({ error: "No statement rows found in CSV." });
      }

      const refs = [
        ...new Set(rows.map((r) => r.payment_ref.toUpperCase()).filter(Boolean)),
      ];

      await client.query("BEGIN");

      const claimsRes = await client.query(
        `
        SELECT id, student_id, due_id, payment_ref, amount_kobo, status
        FROM payment_claims
        WHERE UPPER(TRIM(payment_ref)) = ANY($1::text[]) AND LOWER(status) <> 'rejected'
        FOR UPDATE
        `,
        [refs]
      );

      const claimByRef = new Map();
      for (const c of claimsRes.rows) {
        claimByRef.set(String(c.payment_ref || "").trim().toUpperCase(), c);
      }

      const shared = new Set();
      const seen = new Set();
      for (const c of claimsRes.rows) {
        const ref = String(c.payment_ref || "").trim().toUpperCase();
        if (seen.has(ref)) shared.add(ref);
        seen.add(ref);
      }

      const results = [];
      let approvedCount = 0;

      for (const row of rows) {
        const key = row.payment_ref.toUpperCase();
        const claim = claimByRef.get(key);

        if (!key || !Number.isInteger(row.amount_kobo) || row.amount_kobo <= 0) {
          results.push({ ...row, outcome: "invalid_row" });
          continue;
        }

        if (!claim) {
          results.push({ ...row, outcome: "unmatched_bank_row" });
          continue;
        }

        if (shared.has(key)) {
          results.push({ ...row, outcome: "duplicate_reference" });
          continue;
        }

        if (Number(claim.amount_kobo) !== row.amount_kobo) {
          results.push({
            ...row,
            claim_id: claim.id,
            claim_status: claim.status,
            expected_amount: Number(claim.amount_kobo) / 100,
            outcome: "amount_mismatch",
          });
          continue;
        }

        if (String(claim.status || "").toLowerCase() !== "pending") {
          results.push({
            ...row,
            claim_id: claim.id,
            claim_status: claim.status,
            outcome: "already_processed",
          });
          continue;
        }

        if (apply) {
          await client.query(
            `
            UPDATE payment_claims
            SET status = 'verified', verified_by = $2, verified_at = NOW(), rejection_reason = NULL
            WHERE id = $1
            `,
            [claim.id, req.financeSession.actor]
          );
          await updateStudentDueStatus(client, claim.student_id, claim.due_id, "paid");
          approvedCount += 1;
          claim.status = "verified";
          await audit(client, "finance", req.financeSession.actor, "claim_approved_csv", claim.id);
          results.push({ ...row, claim_id: claim.id, outcome: "approved" });
        } else {
          results.push({ ...row, claim_id: claim.id, outcome: "ready_to_approve" });
        }
      }

      await client.query("COMMIT");

      return res.json({
        applied: apply,
        approved_count: approvedCount,
        summary: {
          total_rows: results.length,
          ready_or_approved: results.filter((r) =>
            ["ready_to_approve", "approved"].includes(r.outcome)
          ).length,
          amount_mismatch: results.filter((r) => r.outcome === "amount_mismatch").length,
          already_processed: results.filter((r) => r.outcome === "already_processed").length,
          unmatched_bank_row: results.filter((r) => r.outcome === "unmatched_bank_row")
            .length,
          invalid_row: results.filter((r) => r.outcome === "invalid_row").length,
        },
        results,
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("POST /api/finance/reconcile-csv error:", err);
      return res.status(400).json({
        error: err.message || "CSV reconciliation failed.",
      });
    } finally {
      client.release();
    }
  }
);

// Undo a mistaken approval. The claim becomes rejected, so the student sees why and can resubmit.
app.post("/api/finance/claims/:id/reverse", requireFinanceAuth, async (req, res) => {
  const claimId = String(req.params.id || "").trim();
  const reason = String(req.body?.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "Enter a reason." });

  const client = await pool.connect();
  const refuse = async (code, error) => {
    await client.query("ROLLBACK");
    res.status(code).json({ error });
  };
  try {
    await client.query("BEGIN");
    const claim = (await client.query("SELECT * FROM payment_claims WHERE id::text = $1 FOR UPDATE", [claimId])).rows[0];
    if (!claim) return await refuse(404, "Claim not found.");
    if (String(claim.status).toLowerCase() !== "verified") return await refuse(409, "Only an approved claim can be reversed.");
    // Older approvals may rest on records this app never saw, so they are left alone
    const logged = (await relationExists(client, "audit_logs")) &&
      (await client.query("SELECT 1 FROM audit_logs WHERE target_type = 'payment_claim' AND target_id = $1 AND action IN ('claim_approved', 'claim_approved_csv')", [claimId])).rowCount;
    if (!logged) return await refuse(409, "This approval isn’t in the audit log, so it can’t be reversed here.");

    let level = parseDueLevelFromId(claim.due_id);
    const hasStudentDues = await relationExists(client, "student_dues");
    if (!level && hasStudentDues)
      level = Number((await client.query("SELECT level FROM student_dues WHERE id::text = $1", [String(claim.due_id)])).rows[0]?.level) || null;
    if (!level) return await refuse(409, "The due for this claim couldn’t be identified.");
    await lockDue(client, claim.student_id, level);

    await client.query("UPDATE payment_claims SET status = 'rejected', rejection_reason = $2, verified_by = NULL, verified_at = NULL WHERE id = $1", [claim.id, `Approval reversed: ${reason}`]);

    // Another approved claim or online payment still counts; otherwise the due goes back to unpaid
    const proof = await dueEvidence(client, claim.student_id, level);
    const status = proof === "paid" ? "paid" : proof === "pending" ? "pending_confirmation" : "not_paid";
    const student = await getStudentRecord(client, claim.student_id);
    if (await relationExists(client, "student_level_dues"))
      await client.query("UPDATE student_level_dues SET status = $3, updated_at = NOW() WHERE UPPER(reg_no) = UPPER($1) AND due_level = $2", [student?.reg_no || "", level, status]);
    if (hasStudentDues)
      await client.query("UPDATE student_dues SET status = $3, updated_at = NOW() WHERE student_id = $1 AND (id::text = $2 OR code = $4) AND status <> 'waived'",
        [claim.student_id, String(claim.due_id), { paid: "paid", pending_confirmation: "pending", not_paid: "unpaid" }[status], `level-${level}`]);

    await audit(client, "finance", req.financeSession.actor, "claim_approval_reversed", claim.id,
      { reason, level, restoredStatus: status, previousVerifiedBy: claim.verified_by, previousVerifiedAt: claim.verified_at });
    await client.query("COMMIT");
    res.json({ ok: true, status });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Reverse approval error:", err);
    res.status(500).json({ error: "Couldn’t reverse the approval." });
  } finally {
    client.release();
  }
});

app.use((req, res) => {
  return res.status(404).json({
    error: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

app.use((err, _req, res, _next) => {
  console.error("Unhandled Express error:", err);
  if (err?.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: "That file is too large. The limit is 2 MB." });
  if (err?.message === "Origin not allowed by CORS") {
    return res.status(403).json({ error: err.message });
  }
  return res.status(500).json({ error: "Internal server error." });
});

app.listen(PORT, HOST, () => {
  console.log(`CUMESA API listening on http://${HOST}:${PORT}`);
  if (FRONTEND_DIR) {
    console.log(`Serving static frontend from ${FRONTEND_DIR}`);
  }
});