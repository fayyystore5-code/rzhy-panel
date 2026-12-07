import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import pg from "pg";
import { randomUUID } from "node:crypto";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT || 3001);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error("JWT_SECRET wajib diisi dengan minimal 32 karakter.");
  process.exit(1);
}
app.use(helmet());
app.use(cors({ origin: process.env.CLIENT_ORIGIN || "http://localhost:5173" }));
app.use(express.json({ limit: "20kb" }));
app.use("/api", rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }));

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function initDatabase() {
  await pool.query(`
    INSERT INTO reaction_progress(id, count)
    VALUES(1, 0)
    ON CONFLICT (id) DO NOTHING
  `);

  const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (adminEmail && adminPassword) {
    const existing = await pool.query(
      "SELECT id FROM users WHERE email=$1",
      [adminEmail]
    );

    if (existing.rowCount === 0) {
      const hash = await bcrypt.hash(adminPassword, 12);
      await pool.query(
        "INSERT INTO users(email,password_hash,role,vip) VALUES($1,$2,$3,$4)",
        [adminEmail, hash, "admin", true]
      );
      console.log(`Admin awal dibuat: ${adminEmail}`);
    }
  }
}

const challenges = new Map();
function issueChallenge() {
  const a = Math.floor(Math.random() * 8) + 2;
  const b = Math.floor(Math.random() * 8) + 2;
  const id = randomUUID();
  challenges.set(id, { answer: String(a + b), expires: Date.now() + 5 * 60_000 });
  return { id, question: `${a} + ${b} = ?` };
}
function makeToken(user) {
  return jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: "7d" });
}
function safeUser(user) {
  return { id: user.id, email: user.email, role: user.role, vip: Boolean(user.vip), credits: Number(user.credits || 0) };
}
async function auth(req, res, next) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(
      "SELECT id,email,role,vip,credits FROM users WHERE id=$1",
      [payload.id]
    );
    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: "Akun tidak ditemukan." });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "Sesi tidak valid. Silakan login lagi." });
  }
}

const adminOnly = (req, res, next) =>
  req.user.role === "admin" ? next() : res.status(403).json({ error: "Khusus admin." });

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "RAFZHUY PANEL" }));
app.get("/api/captcha", (_req, res) => res.json(issueChallenge()));

app.post("/api/auth/register", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 8)
    return res.status(400).json({ error: "Email tidak valid atau password kurang dari 8 karakter." });

  try {
    const hash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      "INSERT INTO users(email,password_hash) VALUES($1,$2) RETURNING id,email,role,vip,credits",
      [email, hash]
    );
    const user = result.rows[0];
    res.json({ token: makeToken(user), user: safeUser(user) });
  } catch (error) {
    if (error.code === "23505")
      return res.status(409).json({ error: "Email sudah terdaftar." });
    console.error("Register error:", error);
    res.status(500).json({ error: "Gagal membuat akun." });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  try {
    const result = await pool.query("SELECT * FROM users WHERE email=$1", [email]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(String(req.body.password || ""), user.password_hash)))
      return res.status(401).json({ error: "Email atau password salah." });
    res.json({ token: makeToken(user), user: safeUser(user) });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Gagal login." });
  }
});

async function getQuota(user) {
  const dates = await pool.query(`
    SELECT
      (CURRENT_TIMESTAMP + INTERVAL '7 hours')::date AS today,
      (created_at + INTERVAL '7 hours')::date AS registered
    FROM users WHERE id=$1
  `, [user.id]);

  const { today, registered } = dates.rows[0];
  const dayResult = await pool.query(
    "SELECT ($1::date - $2::date)::int AS n",
    [today, registered]
  );
  const dayIndex = dayResult.rows[0].n;

  const usedResult = await pool.query(`
    SELECT COUNT(*)::int AS n FROM requests
    WHERE user_id=$1
      AND (created_at + INTERVAL '7 hours')::date=$2::date
      AND status='sent'
  `, [user.id, today]);

  const used = usedResult.rows[0].n;
  const isAdmin = user.role === "admin";
  const isVip = Boolean(user.vip);
  const freeActive = dayIndex >= 0 && dayIndex < 4;
  const freeRemaining = freeActive ? Math.max(0, 3 - used) : 0;

  return {
    day: dayIndex + 1,
    used,
    freeRemaining,
    credits: Number(user.credits || 0),
    freeActive,
    unlimited: isAdmin || isVip
  };
}

app.get("/api/me", auth, async (req, res) => {
  try {
    const quota = await getQuota(req.user);
    res.json({
      user: safeUser(req.user),
      ...quota,
      limit: quota.unlimited ? null : quota.freeRemaining + quota.credits
    });
  } catch (error) {
    console.error("Me error:", error);
    res.status(500).json({ error: "Gagal mengambil data akun." });
  }
});

app.get("/api/history", auth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT recipient,message_id,emoji,status,detail,created_at
      FROM requests WHERE user_id=$1 ORDER BY id DESC LIMIT 30
    `, [req.user.id]);
    res.json({ history: result.rows });
  } catch (error) {
    console.error("History error:", error);
    res.status(500).json({ error: "Gagal mengambil riwayat." });
  }
});

// ===== Nexa upstream (server-side only) =====
// Endpoint diambil dari .env (NEXA_API_URL) supaya tidak tertulis di source code.
// Timeout minimal 2 menit; default 3 menit, bisa diatur lewat NEXA_TIMEOUT_MS.
const NEXA_API_URL = String(process.env.NEXA_API_URL || "").trim();
const NEXA_TIMEOUT_MS = Math.max(120_000, Number(process.env.NEXA_TIMEOUT_MS) || 180_000);

function requestNexa(query) {
  return new Promise((resolve, reject) => {
    const base = new URL(NEXA_API_URL);
    const client = base.protocol === "http:" ? http : https;
    const sep = base.search ? "&" : "?";
    const req = client.request({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || undefined,
      path: base.pathname + base.search + sep + query,
      method: "GET",
      headers: { "Accept": "application/json", "User-Agent": "RafzhuyPanel/1.0" }
    }, (upstream) => {
      let body = "";
      upstream.setEncoding("utf8");
      upstream.on("data", chunk => {
        body += chunk;
        if (body.length > 1_000_000) upstream.destroy(new Error("Response terlalu besar"));
      });
      upstream.on("end", () => {
        clearTimeout(timer);
        let data = {};
        try { data = JSON.parse(body); } catch {}
        resolve({ status: upstream.statusCode || 0, data });
      });
      upstream.on("error", err => { clearTimeout(timer); reject(err); });
    });
    const timer = setTimeout(() => {
      const err = new Error("Nexa timeout");
      err.code = "NEXA_TIMEOUT";
      req.destroy(err);
    }, NEXA_TIMEOUT_MS);
    req.on("error", err => { clearTimeout(timer); reject(err); });
    req.end();
  });
}

// ===== Emoji parsing =====
// Menerima array ["⚡","💙"] ATAU string "⚡,💙" / "⚡, 💙" / "⚡💙".
// Hasil akhir selalu array emoji valid (unik, urut sesuai input).
const ALLOWED_EMOJIS = ["⚡","💙","🔥","😍","👍","❤️","😂","🎉","😮","🙏","🥰","💯"];
const MAX_EMOJIS = 4;
const stripVS = s => s.replace(/️/g, ""); // "❤" dan "❤️" dianggap sama
const ALLOWED_MAP = new Map(ALLOWED_EMOJIS.map(e => [stripVS(e), e]));
const graphemes = new Intl.Segmenter("id", { granularity: "grapheme" });

function parseEmojis(input) {
  const raw = Array.isArray(input) ? input.map(String).join(",") : String(input ?? "");
  const emojis = [];
  const invalid = [];
  for (const part of raw.split(/[,，、\s]+/)) {
    if (!part) continue;
    // Pecah per grapheme supaya "⚡💙" (tanpa koma) tetap terbaca 2 emoji
    for (const { segment } of graphemes.segment(part)) {
      const key = stripVS(segment.trim());
      if (!key) continue;
      const canon = ALLOWED_MAP.get(key);
      if (!canon) { invalid.push(segment); continue; }
      if (!emojis.includes(canon)) emojis.push(canon);
    }
  }
  return { emojis, invalid };
}

app.post("/api/reaction", auth, async (req, res) => {
  const channelUrl = String(req.body.channelUrl || "").trim();
  const { emojis, invalid } = parseEmojis(req.body.emojis);

  if (!process.env.NEXA_API_KEY || !NEXA_API_URL)
    return res.status(503).json({ error: "NEXA_API_URL / NEXA_API_KEY belum diisi di .env." });

  if (invalid.length)
    return res.status(400).json({ error: `Emoji tidak didukung: ${invalid.join(" ")}` });

  if (emojis.length < 1 || emojis.length > MAX_EMOJIS)
    return res.status(400).json({ error: `Pilih 1 sampai ${MAX_EMOJIS} emoji yang valid.` });

  let parsed;
  try {
    parsed = new URL(channelUrl);
  } catch {
    return res.status(400).json({ error: "Link WhatsApp Channel tidak valid." });
  }

  if (!["whatsapp.com", "www.whatsapp.com"].includes(parsed.hostname) ||
      !parsed.pathname.startsWith("/channel/"))
    return res.status(400).json({ error: "Link WhatsApp Channel tidak valid." });

  let quota;
  try {
    quota = await getQuota(req.user);
  } catch (error) {
    console.error("Quota error:", error);
    return res.status(500).json({ error: "Gagal memeriksa limit akun." });
  }

  let chargedCredit = false;

  if (!quota.unlimited && quota.freeRemaining <= 0) {
    try {
      const debit = await pool.query(
        "UPDATE users SET credits=credits-1 WHERE id=$1 AND credits>0 RETURNING id",
        [req.user.id]
      );

      if (debit.rowCount === 0)
        return res.status(429).json({ error: "Limit gratis habis. Silakan beli limit terlebih dahulu." });

      chargedCredit = true;
    } catch (error) {
      console.error("Credit debit error:", error);
      return res.status(500).json({ error: "Gagal memproses limit akun." });
    }
  }

  try {
    const reactionParam = emojis.map(encodeURIComponent).join(",");
    const query =
      `key=${encodeURIComponent(process.env.NEXA_API_KEY)}` +
      `&url=${encodeURIComponent(channelUrl)}` +
      `&reaction=${reactionParam}`;

    console.log(`[NEXA] reaction: ${emojis.join(",")} | timeout ${NEXA_TIMEOUT_MS / 1000}s`);
    const started = Date.now();
    const { status, data } = await requestNexa(query);

    console.log(`[NEXA] HTTP ${status} dalam ${((Date.now() - started) / 1000).toFixed(1)}s | success=${data.result?.success === true}`);

    if (status < 200 || status >= 300 || data.result?.success !== true) {
      if (chargedCredit)
        await pool.query("UPDATE users SET credits=credits+1 WHERE id=$1", [req.user.id]);

      return res.status(502).json({ error: data.result?.message || "Nexa API gagal." });
    }

    const detail = data.result?.message || "Permintaan reaction diterima Nexa.";

    await pool.query(
      `INSERT INTO requests(user_id,recipient,message_id,emoji,status,detail)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [req.user.id, "WhatsApp Channel", channelUrl, emojis.join(","), "sent", detail]
    );

    return res.json({ ok: true, message: detail, channelUrl, emojis, reaction: emojis.join(",") });
  } catch (error) {
    if (chargedCredit) {
      try {
        await pool.query("UPDATE users SET credits=credits+1 WHERE id=$1", [req.user.id]);
      } catch (refundError) {
        console.error("Credit refund error:", refundError);
      }
    }

    console.error("[NEXA] error:", error.code || error.name || "UNKNOWN");

    if (error.code === "NEXA_TIMEOUT")
      return res.status(504).json({ error: `Server reaction tidak merespons dalam ${Math.round(NEXA_TIMEOUT_MS / 1000)} detik. Coba lagi.` });

    return res.status(502).json({ error: "Gagal menghubungi server reaction." });
  }
});

app.get("/api/progress", auth, async (_req, res) => {
  try {
    const result = await pool.query("SELECT count,updated_at FROM reaction_progress WHERE id=1");
    res.json(result.rows[0] || { count: 0, updated_at: null });
  } catch (error) {
    console.error("Progress error:", error);
    res.status(500).json({ error: "Gagal mengambil progres." });
  }
});

app.patch("/api/admin/progress", auth, adminOnly, async (req, res) => {
  const count = Number(req.body.count);
  if (!Number.isInteger(count) || count < 0 || count > 2000)
    return res.status(400).json({ error: "Jumlah harus bilangan bulat 0 sampai 2000." });

  try {
    await pool.query(
      "UPDATE reaction_progress SET count=$1,updated_at=CURRENT_TIMESTAMP WHERE id=1",
      [count]
    );
    res.json({ ok: true, count });
  } catch (error) {
    console.error("Update progress error:", error);
    res.status(500).json({ error: "Gagal memperbarui progres." });
  }
});

app.get("/api/admin/users", auth, adminOnly, async (_req, res) => {
  try {
    const result = await pool.query(
      "SELECT id,email,role,vip,created_at FROM users ORDER BY id DESC"
    );
    res.json({ users: result.rows });
  } catch (error) {
    console.error("Users error:", error);
    res.status(500).json({ error: "Gagal mengambil pengguna." });
  }
});

app.patch("/api/admin/users/:id/vip", auth, adminOnly, async (req, res) => {
  const vip = Boolean(req.body.vip);
  try {
    const result = await pool.query(
      "UPDATE users SET vip=$1 WHERE id=$2 AND role!='admin' RETURNING id",
      [vip, Number(req.params.id)]
    );
    if (!result.rowCount)
      return res.status(404).json({ error: "User tidak ditemukan atau akun admin tidak dapat diubah." });
    res.json({ ok: true });
  } catch (error) {
    console.error("VIP update error:", error);
    res.status(500).json({ error: "Gagal memperbarui VIP." });
  }
});

// ===== Pembelian limit melalui DANA =====
const limitPackages = {
  20: 2000,
  50: 5000,
  350: 10000,
  500: 20000,
  600: 35000,
  700: 36000,
  800: 37000,
  900: 38000
};

app.get("/api/limit/packages", auth, (_req, res) => {
  res.json({
    dana: "083898785200",
    packages: [
      { limit: 20, price: 2000 },
      { limit: 50, price: 5000 },
      { limit: 350, price: 10000 },
      { limit: 500, price: 20000 },
      { limit: 600, price: 35000 },
      { limit: 700, price: 36000 },
      { limit: 800, price: 37000 },
      { limit: 900, price: 38000 }
    ]
  });
});

app.post("/api/orders", auth, async (req, res) => {
  const packageLimit = Number(req.body.packageLimit);
  const paymentNote = String(req.body.paymentNote || "").trim().slice(0, 200);

  if (!limitPackages[packageLimit])
    return res.status(400).json({ error: "Paket limit tidak valid." });

  if (paymentNote.length < 3)
    return res.status(400).json({ error: "Isi catatan atau nomor referensi pembayaran." });

  try {
    const result = await pool.query(
      `INSERT INTO limit_orders(user_id,package_limit,price,payment_note)
       VALUES($1,$2,$3,$4) RETURNING id`,
      [req.user.id, packageLimit, limitPackages[packageLimit], paymentNote]
    );

    res.json({
      ok: true,
      orderId: result.rows[0].id,
      message: "Pesanan dibuat. Silakan transfer DANA dan tunggu konfirmasi admin."
    });
  } catch (error) {
    console.error("Create order error:", error);
    res.status(500).json({ error: "Gagal membuat pesanan." });
  }
});

app.get("/api/orders", auth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id,package_limit,price,payment_method,payment_note,status,created_at,approved_at
       FROM limit_orders WHERE user_id=$1 ORDER BY id DESC LIMIT 30`,
      [req.user.id]
    );
    res.json({ orders: result.rows });
  } catch (error) {
    console.error("Orders error:", error);
    res.status(500).json({ error: "Gagal mengambil pesanan." });
  }
});

app.get("/api/admin/orders", auth, adminOnly, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT o.id,o.user_id,u.email,o.package_limit,o.price,o.payment_method,
             o.payment_note,o.status,o.created_at,o.approved_at
      FROM limit_orders o JOIN users u ON u.id=o.user_id
      ORDER BY o.id DESC LIMIT 100
    `);
    res.json({ orders: result.rows });
  } catch (error) {
    console.error("Admin orders error:", error);
    res.status(500).json({ error: "Gagal mengambil pesanan." });
  }
});

app.patch("/api/admin/orders/:id", auth, adminOnly, async (req, res) => {
  const status = String(req.body.status || "");
  if (!["approved", "rejected"].includes(status))
    return res.status(400).json({ error: "Status pesanan tidak valid." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const result = await client.query(
      "SELECT id,user_id,package_limit,status FROM limit_orders WHERE id=$1 FOR UPDATE",
      [Number(req.params.id)]
    );
    const order = result.rows[0];

    if (!order) throw new Error("NOT_FOUND");
    if (order.status !== "pending") throw new Error("ALREADY_PROCESSED");

    if (status === "approved") {
      await client.query(
        "UPDATE users SET credits=credits+$1 WHERE id=$2",
        [order.package_limit, order.user_id]
      );
    }

    await client.query(
      "UPDATE limit_orders SET status=$1,approved_at=CURRENT_TIMESTAMP WHERE id=$2",
      [status, order.id]
    );

    await client.query("COMMIT");
    res.json({
      ok: true,
      message: status === "approved"
        ? "Pembayaran disetujui dan Coin berhasil ditambahkan."
        : "Pesanan ditolak."
    });
  } catch (error) {
    await client.query("ROLLBACK");

    if (error.message === "NOT_FOUND")
      return res.status(404).json({ error: "Pesanan tidak ditemukan." });
    if (error.message === "ALREADY_PROCESSED")
      return res.status(409).json({ error: "Pesanan sudah diproses sebelumnya." });

    console.error("[ORDER]", error);
    res.status(500).json({ error: "Gagal memproses pesanan." });
  } finally {
    client.release();
  }
});

const clientDistPath = path.resolve(__dirname, "dist");
app.use(express.static(clientDistPath));

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/")) return next();
  res.sendFile(path.join(clientDistPath, "index.html"), err => {
    if (err) next(err);
  });
});

initDatabase()
  .then(() => {
    const server = app.listen(PORT, () =>
      console.log(`RAFZHUY API PostgreSQL berjalan di http://localhost:${PORT}`)
    );

    server.requestTimeout = NEXA_TIMEOUT_MS + 60_000;
    server.timeout = NEXA_TIMEOUT_MS + 60_000;
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 70_000;
  })
  .catch(error => {
    console.error("Gagal menginisialisasi PostgreSQL:", error);
    process.exit(1);
  });
