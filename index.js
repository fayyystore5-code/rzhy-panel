import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import Database from "better-sqlite3";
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

const db = new Database(path.join(__dirname, "rafzhuy.sqlite"));
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 email TEXT UNIQUE NOT NULL,
 password_hash TEXT NOT NULL,
 role TEXT NOT NULL DEFAULT 'user',
 vip INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS requests (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 user_id INTEGER NOT NULL,
 recipient TEXT NOT NULL,
 message_id TEXT NOT NULL,
 emoji TEXT NOT NULL,
 status TEXT NOT NULL,
 detail TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(user_id) REFERENCES users(id)
);`);

db.exec(`
CREATE TABLE IF NOT EXISTS reaction_progress (
 id INTEGER PRIMARY KEY CHECK(id=1),
 count INTEGER NOT NULL DEFAULT 0,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO reaction_progress(id,count) VALUES(1,0);
`);


// ===== Sistem pembelian limit =====
const userColumns = db.pragma("table_info(users)");
if (!userColumns.some(column => column.name === "credits")) {
  db.exec("ALTER TABLE users ADD COLUMN credits INTEGER NOT NULL DEFAULT 0");
}

db.exec(`
CREATE TABLE IF NOT EXISTS limit_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  package_limit INTEGER NOT NULL,
  price INTEGER NOT NULL,
  payment_method TEXT NOT NULL DEFAULT 'DANA',
  payment_note TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approved_at TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id)
);
`);

const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const adminPassword = process.env.ADMIN_PASSWORD;
if (adminEmail && adminPassword) {
  const existing = db.prepare("SELECT id FROM users WHERE email=?").get(adminEmail);
  if (!existing) {
    db.prepare("INSERT INTO users(email,password_hash,role,vip) VALUES(?,?,?,1)")
      .run(adminEmail, bcrypt.hashSync(adminPassword, 12), "admin");
    console.log(`Admin awal dibuat: ${adminEmail}`);
  }
}

const challenges = new Map();
function issueChallenge() {
  const a = Math.floor(Math.random() * 8) + 2;
  const b = Math.floor(Math.random() * 8) + 2;
  const id = crypto.randomUUID();
  challenges.set(id, { answer: String(a + b), expires: Date.now() + 5 * 60_000 });
  return { id, question: `${a} + ${b} = ?` };
}
function makeToken(user) {
  return jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: "7d" });
}
function safeUser(user) {
  return { id: user.id, email: user.email, role: user.role, vip: Boolean(user.vip), credits: Number(user.credits || 0) };
}
function auth(req, res, next) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db.prepare("SELECT id,email,role,vip,credits FROM users WHERE id=?").get(payload.id);
    if (!user) return res.status(401).json({ error: "Akun tidak ditemukan." });
    req.user = user;
    next();
  } catch { return res.status(401).json({ error: "Sesi tidak valid. Silakan login lagi." }); }
}
const adminOnly = (req, res, next) => req.user.role === "admin" ? next() : res.status(403).json({ error: "Khusus admin." });

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "RAFZHUY PANEL" }));
app.get("/api/captcha", (_req, res) => res.json(issueChallenge()));

app.post("/api/auth/register", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 8)
    return res.status(400).json({ error: "Email tidak valid atau password kurang dari 8 karakter." });
  try {
    const info = db.prepare("INSERT INTO users(email,password_hash) VALUES(?,?)")
      .run(email, await bcrypt.hash(password, 12));
    const user = db.prepare("SELECT id,email,role,vip FROM users WHERE id=?").get(info.lastInsertRowid);
    res.json({ token: makeToken(user), user: safeUser(user) });
  } catch { res.status(409).json({ error: "Email sudah terdaftar." }); }
});

app.post("/api/auth/login", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const user = db.prepare("SELECT * FROM users WHERE email=?").get(email);
  if (!user || !(await bcrypt.compare(String(req.body.password || ""), user.password_hash)))
    return res.status(401).json({ error: "Email atau password salah." });
  res.json({ token: makeToken(user), user: safeUser(user) });
});
function getQuota(user) {
  const today = db.prepare("SELECT date('now','+7 hours') AS today").get().today;
  const registered = db.prepare(
    "SELECT date(created_at,'+7 hours') AS day FROM users WHERE id=?"
  ).get(user.id).day;

  const dayIndex = db.prepare(
    "SELECT CAST(julianday(?) - julianday(?) AS INTEGER) AS n"
  ).get(today, registered).n;

  const used = db.prepare(
    "SELECT COUNT(*) AS n FROM requests WHERE user_id=? AND date(created_at,'+7 hours')=? AND status='sent'"
  ).get(user.id, today).n;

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

app.get("/api/me", auth, (req, res) => {
  const quota = getQuota(req.user);
  res.json({
    user: safeUser(req.user),
    ...quota,
    limit: quota.unlimited ? null : quota.freeRemaining + quota.credits
  });
});
app.get("/api/history", auth, (req, res) => {
  const rows = db.prepare("SELECT recipient,message_id,emoji,status,detail,created_at FROM requests WHERE user_id=? ORDER BY id DESC LIMIT 30")
    .all(req.user.id);
  res.json({ history: rows });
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
    return res.status(503).json({error:"NEXA_API_URL / NEXA_API_KEY belum diisi di .env."});

  if (invalid.length)
    return res.status(400).json({error:`Emoji tidak didukung: ${invalid.join(" ")}`});

  if (emojis.length < 1 || emojis.length > MAX_EMOJIS)
    return res.status(400).json({error:`Pilih 1 sampai ${MAX_EMOJIS} emoji yang valid.`});

  let parsed;
  try {
    parsed = new URL(channelUrl);
  } catch {
    return res.status(400).json({error:"Link WhatsApp Channel tidak valid."});
  }
  if (!["whatsapp.com","www.whatsapp.com"].includes(parsed.hostname) ||
      !parsed.pathname.startsWith("/channel/"))
    return res.status(400).json({error:"Link WhatsApp Channel tidak valid."});

  const quota = getQuota(req.user);
  let chargedCredit = false;

  if (!quota.unlimited && quota.freeRemaining <= 0) {
    const debit = db.prepare(
      "UPDATE users SET credits=credits-1 WHERE id=? AND credits>0"
    ).run(req.user.id);

    if (!debit.changes)
      return res.status(429).json({error:"Limit gratis habis. Silakan beli limit terlebih dahulu."});

    chargedCredit = true;
  }

  try {

    // Koma dikirim APA ADANYA (bukan %2C). Hanya emoji-nya yang di-encode.
    // Request ini jalan di SERVER (Node), bukan di browser — endpoint & key tidak pernah dikirim ke client.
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
      if (chargedCredit) db.prepare("UPDATE users SET credits=credits+1 WHERE id=?").run(req.user.id);
      return res.status(502).json({error:data.result?.message || "Nexa API gagal."});
    }

    const detail = data.result?.message || "Permintaan reaction diterima Nexa.";
    db.prepare("INSERT INTO requests(user_id,recipient,message_id,emoji,status,detail) VALUES(?,?,?,?,?,?)")
      .run(req.user.id,"WhatsApp Channel",channelUrl,emojis.join(","),"sent",detail);

    return res.json({ok:true,message:detail,channelUrl,emojis,reaction:emojis.join(",")});
  } catch (error) {
    if (chargedCredit) db.prepare("UPDATE users SET credits=credits+1 WHERE id=?").run(req.user.id);
    console.error("[NEXA] error:", error.code || error.name || "UNKNOWN");
    if (error.code === "NEXA_TIMEOUT")
      return res.status(504).json({error:`Server reaction tidak merespons dalam ${Math.round(NEXA_TIMEOUT_MS / 1000)} detik. Coba lagi.`});
    return res.status(502).json({error:"Gagal menghubungi server reaction."});
  }
});
app.get("/api/progress", auth, (_req, res) => {
  const row = db.prepare("SELECT count,updated_at FROM reaction_progress WHERE id=1").get();
  res.json(row);
});

app.patch("/api/admin/progress", auth, adminOnly, (req, res) => {
  const count = Number(req.body.count);
  if (!Number.isInteger(count) || count < 0 || count > 2000) {
    return res.status(400).json({ error: "Jumlah harus bilangan bulat 0 sampai 2000." });
  }
  db.prepare("UPDATE reaction_progress SET count=?,updated_at=CURRENT_TIMESTAMP WHERE id=1").run(count);
  res.json({ ok: true, count });
});

app.get("/api/admin/users", auth, adminOnly, (_req, res) => {
  const users = db.prepare("SELECT id,email,role,vip,created_at FROM users ORDER BY id DESC").all();
  res.json({ users: users.map(u => ({ ...u, vip: Boolean(u.vip) })) });
});
app.patch("/api/admin/users/:id/vip", auth, adminOnly, (req, res) => {
  const vip = req.body.vip ? 1 : 0;
  const info = db.prepare("UPDATE users SET vip=? WHERE id=? AND role!='admin'").run(vip, Number(req.params.id));
  if (!info.changes) return res.status(404).json({ error: "User tidak ditemukan atau akun admin tidak dapat diubah." });
  res.json({ ok: true });
});


// ===== Pembelian limit melalui DANA =====
const limitPackages = {
  10: 5000,
  25: 10000,
  50: 20000
};

app.get("/api/limit/packages", auth, (_req, res) => {
  res.json({
    dana: "083898785200",
    packages: [
      { limit: 10, price: 5000 },
      { limit: 25, price: 10000 },
      { limit: 50, price: 20000 }
    ]
  });
});

app.post("/api/orders", auth, (req, res) => {
  const packageLimit = Number(req.body.packageLimit);
  const paymentNote = String(req.body.paymentNote || "").trim().slice(0, 200);

  if (!limitPackages[packageLimit])
    return res.status(400).json({ error: "Paket limit tidak valid." });

  if (paymentNote.length < 3)
    return res.status(400).json({ error: "Isi catatan atau nomor referensi pembayaran." });

  const result = db.prepare(
    "INSERT INTO limit_orders(user_id,package_limit,price,payment_note) VALUES(?,?,?,?)"
  ).run(req.user.id, packageLimit, limitPackages[packageLimit], paymentNote);

  res.json({
    ok: true,
    orderId: result.lastInsertRowid,
    message: "Pesanan dibuat. Silakan transfer DANA dan tunggu konfirmasi admin."
  });
});

app.get("/api/orders", auth, (req, res) => {
  const orders = db.prepare(
    "SELECT id,package_limit,price,payment_method,payment_note,status,created_at,approved_at FROM limit_orders WHERE user_id=? ORDER BY id DESC LIMIT 30"
  ).all(req.user.id);
  res.json({ orders });
});

app.get("/api/admin/orders", auth, adminOnly, (_req, res) => {
  const orders = db.prepare(
    `SELECT o.id,o.user_id,u.email,o.package_limit,o.price,o.payment_method,
            o.payment_note,o.status,o.created_at,o.approved_at
     FROM limit_orders o JOIN users u ON u.id=o.user_id
     ORDER BY o.id DESC LIMIT 100`
  ).all();
  res.json({ orders });
});

app.patch("/api/admin/orders/:id", auth, adminOnly, (req, res) => {
  const status = String(req.body.status || "");
  if (!["approved", "rejected"].includes(status))
    return res.status(400).json({ error: "Status pesanan tidak valid." });

  try {
    const updateOrder = db.transaction(() => {
      const order = db.prepare(
        "SELECT id,user_id,package_limit,status FROM limit_orders WHERE id=?"
      ).get(Number(req.params.id));

      if (!order) throw new Error("NOT_FOUND");
      if (order.status !== "pending") throw new Error("ALREADY_PROCESSED");

      if (status === "approved") {
        db.prepare("UPDATE users SET credits=credits+? WHERE id=?")
          .run(order.package_limit, order.user_id);
      }

      db.prepare(
        "UPDATE limit_orders SET status=?,approved_at=CURRENT_TIMESTAMP WHERE id=?"
      ).run(status, order.id);
    });

    updateOrder();
    res.json({ ok: true, message: status === "approved"
      ? "Pembayaran disetujui dan limit ditambahkan."
      : "Pesanan ditolak." });
  } catch (error) {
    if (error.message === "NOT_FOUND")
      return res.status(404).json({ error: "Pesanan tidak ditemukan." });
    if (error.message === "ALREADY_PROCESSED")
      return res.status(409).json({ error: "Pesanan sudah diproses sebelumnya." });
    console.error("[ORDER]", error.message);
    return res.status(500).json({ error: "Gagal memproses pesanan." });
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

const server = app.listen(PORT, () => console.log(`RAFZHUY API berjalan di http://localhost:${PORT}`));
// Pastikan koneksi browser -> server tidak diputus sebelum Nexa selesai
server.requestTimeout = NEXA_TIMEOUT_MS + 60_000;
server.timeout = NEXA_TIMEOUT_MS + 60_000;
server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
