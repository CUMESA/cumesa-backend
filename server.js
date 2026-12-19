import "dotenv/config";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import express from "express";
import cors from "cors";
import multer from "multer";
import pg from "pg";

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

const RECEIPTS_DIR = path.resolve(process.cwd(), "uploads", "receipts");
fs.mkdirSync(RECEIPTS_DIR, { recursive: true });

const STUDENT_COOKIE = "cumesa_session";
const FINANCE_COOKIE = "cumesa_finance_session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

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

app.use(express.json({ limit: "2mb" }));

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
    maxAge: SESSION_TTL_MS,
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

function requireStudentAuth(req, res, next) {
  if (!SESSION_SECRET) {
    return res.status(503).json({ error: "SESSION_SECRET is not configured." });
  }
  const cookies = parseCookies(req);
  const session = verifyToken(cookies[STUDENT_COOKIE], SESSION_SECRET);
  if (!session || session.role !== "student" || !session.studentId) {
    return res.status(401).json({ error: "Student authentication required." });
  }
  req.studentSession = session;
  return next();
}

function requireFinanceAuth(req, res, next) {
  if (!FINANCE_SESSION_SECRET) {
    return res.status(503).json({ error: "FINANCE_SESSION_SECRET is not configured." });
  }
  const cookies = parseCookies(req);
  const session = verifyToken(cookies[FINANCE_COOKIE], FINANCE_SESSION_SECRET);
  if (!session || session.role !== "finance" || !session.actor) {
    return res.status(401).json({ error: "Finance authentication required." });
  }
  req.financeSession = session;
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
  const cols = await getColumns(client, "student_dues");
  const hasCatalogId = cols.has("catalog_id");
  const hasDueId = cols.has("due_id");
  const hasUpdatedAt = cols.has("updated_at");

  const matchClauses = ["id::text = $3"];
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
    `,
    [nextStatus, studentId, String(dueOrCatalogId)]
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
  limits: { fileSize: 5 * 1024 * 1024 },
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
  const matricNo = String(req.body?.matric_no || "").trim().toUpperCase();
  if (!matricNo) {
    return res.status(400).json({ error: "Matric number is required." });
  }

  try {
    const result = await pool.query(
      `SELECT id, full_name, matric_no, current_level FROM students WHERE UPPER(matric_no) = $1`,
      [matricNo]
    );
    const student = result.rows[0];
    if (!student) {
      return res.status(401).json({ error: "Student record not found." });
    }

    const token = signToken(
      {
        role: "student",
        studentId: student.id,
        matricNo: student.matric_no,
        exp: Date.now() + SESSION_TTL_MS,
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
    const studentCols = await getColumns(pool, "students");
    const selectCols = ["id", "full_name", "matric_no", "current_level"].filter((c) =>
      studentCols.has(c)
    );
    if (studentCols.has("reg_no")) selectCols.push("reg_no");

    const result = await pool.query(
      `SELECT ${selectCols.join(", ")} FROM students WHERE id = $1`,
      [req.studentSession.studentId]
    );
    const student = result.rows[0];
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
    const hasStudentDues = await relationExists(pool, "student_dues");
    if (!hasStudentDues) {
      return res.json({ dues: [] });
    }

    const cols = await getColumns(pool, "student_dues");
    const selectParts = [
      "id",
      cols.has("catalog_id") ? "COALESCE(catalog_id, id) AS due_id" : "id AS due_id",
      cols.has("code") ? "code AS due_code" : "NULL::text AS due_code",
      cols.has("label") ? "label AS due_title" : "code AS due_title",
      cols.has("level") ? "level" : "NULL::int AS level",
      cols.has("is_extra_year") ? "is_extra_year" : "false AS is_extra_year",
      cols.has("status") ? "status" : "'unpaid' AS status",
      cols.has("updated_at") ? "updated_at" : "NULL::timestamptz AS updated_at",
    ];

    if (cols.has("amount_kobo")) {
      selectParts.push("amount_kobo, (amount_kobo::numeric / 100) AS amount");
    } else if (cols.has("amount")) {
      selectParts.push("amount");
    } else {
      selectParts.push("0::numeric AS amount");
    }

    const orderBy = cols.has("code") ? "code ASC, id ASC" : "id ASC";

    const result = await pool.query(
      `
      SELECT ${selectParts.join(", ")}
      FROM student_dues
      WHERE student_id = $1
      ORDER BY ${orderBy}
      `,
      [req.studentSession.studentId]
    );
    return res.json({ dues: result.rows });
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
      return res.status(400).json({ error: err.message || "Invalid receipt upload." });
    });
  },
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

      const hasStudentDues = await relationExists(client, "student_dues");
      let dueRow = null;
      if (hasStudentDues) {
        dueRow = await resolveStudentDueRow(
          client,
          req.studentSession.studentId,
          dueId,
          { forUpdate: true }
        );
        if (!dueRow) {
          await client.query("ROLLBACK");
          return res.status(404).json({ error: "Student due not found." });
        }
      }

      const persistedDueId = dueRow?.id || dueId;
      const receiptKey = req.file ? path.basename(req.file.filename) : null;
      const claimCols = await getColumns(client, "payment_claims");
      const returningCols = ["id", "payment_ref", "amount_kobo", "receipt_key", "status"]
        .filter((c) => claimCols.has(c))
        .concat(claimCols.has("created_at") ? ["created_at"] : []);

      const claimRes = await client.query(
        `
        INSERT INTO payment_claims (
          student_id, due_id, payment_ref, account_name, amount_kobo, receipt_key, status
        )
        VALUES ($1, $2, $3, $4, $5, $6, 'pending')
        RETURNING ${returningCols.join(", ")}
        `,
        [
          req.studentSession.studentId,
          persistedDueId,
          paymentRef,
          accountName,
          amountKobo,
          receiptKey,
        ]
      );

      if (hasStudentDues) {
        await updateStudentDueStatus(
          client,
          req.studentSession.studentId,
          persistedDueId,
          "pending"
        );
      }

      await client.query("COMMIT");
      return res.status(201).json({ claim: claimRes.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("POST /api/claims error:", err);
      return res.status(500).json({ error: "Failed to submit claim." });
    } finally {
      client.release();
    }
  }
);

app.post("/api/finance/auth/login", (req, res) => {
  if (!FINANCE_PASSCODE || !FINANCE_SESSION_SECRET) {
    return res.status(503).json({ error: "Finance credentials are not configured." });
  }

  const username = String(req.body?.username || "").trim();
  const passcode = String(req.body?.passcode || "");

  if (
    !timingSafeEqualStr(username, FINANCE_USER) ||
    !timingSafeEqualStr(passcode, FINANCE_PASSCODE)
  ) {
    return res.status(401).json({ error: "Invalid finance credentials." });
  }

  const token = signToken(
    {
      role: "finance",
      actor: FINANCE_USER,
      exp: Date.now() + SESSION_TTL_MS,
    },
    FINANCE_SESSION_SECRET
  );
  setSessionCookie(req, res, FINANCE_COOKIE, token);
  return res.json({ officer: { username: FINANCE_USER } });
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
    if (claimCols.has("due_id")) selectParts.push("pc.due_id, pc.due_id::text AS due_label");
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

    let joinSql = "";
    if (hasStudents && claimCols.has("student_id")) {
      joinSql = "LEFT JOIN students s ON s.id = pc.student_id";
      if (studentCols.has("full_name")) selectParts.push("s.full_name AS student_name");
      if (studentCols.has("matric_no")) selectParts.push("s.matric_no");
      if (studentCols.has("current_level")) selectParts.push("s.current_level");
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

app.get("/api/finance/receipts/:filename", requireFinanceAuth, (req, res) => {
  const raw = String(req.params.filename || "");
  const safeName = path.basename(raw);
  if (safeName !== raw || !safeName) {
    return res.status(400).json({ error: "Invalid receipt filename." });
  }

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

    if (await relationExists(client, "student_dues")) {
      await updateStudentDueStatus(client, claim.student_id, claim.due_id, "paid");
    }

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

    if (await relationExists(client, "student_dues")) {
      await updateStudentDueStatus(client, claim.student_id, claim.due_id, "unpaid");
    }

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
        WHERE UPPER(TRIM(payment_ref)) = ANY($1::text[])
        FOR UPDATE
        `,
        [refs]
      );

      const claimByRef = new Map();
      for (const c of claimsRes.rows) {
        claimByRef.set(String(c.payment_ref || "").trim().toUpperCase(), c);
      }

      const hasStudentDues = await relationExists(client, "student_dues");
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
          if (hasStudentDues) {
            await updateStudentDueStatus(client, claim.student_id, claim.due_id, "paid");
          }
          approvedCount += 1;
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

app.use((req, res) => {
  return res.status(404).json({
    error: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

app.use((err, _req, res, _next) => {
  console.error("Unhandled Express error:", err);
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