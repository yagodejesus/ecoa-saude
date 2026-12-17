require("dotenv").config();

// 🔴 [FIX] Força IPv4 primeiro — evita timeouts (OpenAI e outras APIs externas) em redes com IPv6 quebrado
require("dns").setDefaultResultOrder("ipv4first");

const express = require("express");
const axios = require("axios");
const cheerio = require("cheerio");
const fs = require("fs-extra");
const path = require("path");
const multer = require("multer");
const sharp = require("sharp");
const { execFile } = require("child_process");
const { promisify } = require("util");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const Database = require("better-sqlite3");

// 🔴 [NOVO] Usar ffmpeg-static se disponível (Windows compatibility)
let ffmpegPath = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
try {
  const ffmpegStatic = require("ffmpeg-static");
  if (ffmpegStatic) ffmpegPath = ffmpegStatic;
} catch (e) {
  // ffmpeg-static não instalado, usar PATH padrão do sistema
  console.log("[FFmpeg] Usando ffmpeg do PATH do sistema. Para melhor compatibilidade, instale: npm install ffmpeg-static");
}

// 🔐 [NOVO] Autenticação de clientes
const session = require("express-session");

const execFileAsync = promisify(execFile);
const app = express();

const CONFIG = {
  PORT: Number(process.env.PORT || 3000),
  // 🔴 [NOVO] OpenAI GPT (prioridade). Se OPENAI_API_KEY existir, usa GPT; senão, Ollama.
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || "",
  OPENAI_MODEL: process.env.OPENAI_MODEL || "gpt-4o-mini",
  OLLAMA_HOST: process.env.OLLAMA_HOST || "http://localhost:11434",
  OLLAMA_MODEL: process.env.OLLAMA_MODEL || "gemma3",
  GOOGLE_FACTCHECK_API_KEY: process.env.GOOGLE_FACTCHECK_API_KEY || "",
  // Endereços das fontes de evidência (os testes apontam para servidores simulados)
  FACTCHECK_API_URL: process.env.FACTCHECK_API_URL || "https://factchecktools.googleapis.com/v1alpha1/claims:search",
  NEWS_RSS_URL: process.env.NEWS_RSS_URL || "https://news.google.com/rss/search",
  TEMP_DIR: process.env.TEMP_DIR || "./tmp",
  MAX_SCRAPED_CHARS: Number(process.env.MAX_SCRAPED_CHARS || 5000),
  MAX_VIDEO_FRAMES: Number(process.env.MAX_VIDEO_FRAMES || 6),
  FRAME_INTERVAL_SECONDS: Number(process.env.FRAME_INTERVAL_SECONDS || 8),
  WHISPER_COMMAND: process.env.WHISPER_COMMAND || "",
  WHISPER_MODEL: process.env.WHISPER_MODEL || "",
  MAX_NEWS_ITEMS: Number(process.env.MAX_NEWS_ITEMS || 15),
  NEWS_LOOKBACK_DAYS: Number(process.env.NEWS_LOOKBACK_DAYS || 90),
  APP_URL: process.env.APP_URL || `http://localhost:${process.env.PORT || 3000}`,
  // 👑 [NOVO] Super admins (e-mails separados por vírgula) — uso ilimitado + painel /admin
  ADMIN_EMAILS: (process.env.ADMIN_EMAILS || "").split(",").map(e => e.trim().toLowerCase()).filter(Boolean),
  // 📧 [NOVO] SMTP para e-mails de recuperação de senha (Resend, Gmail, etc)
  SMTP_HOST: process.env.SMTP_HOST || "",
  SMTP_PORT: Number(process.env.SMTP_PORT || 587),
  SMTP_USER: process.env.SMTP_USER || "",
  SMTP_PASS: process.env.SMTP_PASS || "",
  SMTP_FROM: process.env.SMTP_FROM || "",
  // v1.1.0: a triagem de mídia não mostra rótulo nem escore; os valores brutos só saem pela API em modo de pesquisa
  MEDIA_SCREENING_RESEARCH: String(process.env.MEDIA_SCREENING_RESEARCH || "").toLowerCase() === "true",
  // v1.1.0: dias que o registro de atividades é mantido
  ACTIVITY_LOG_RETENTION_DAYS: Number(process.env.ACTIVITY_LOG_RETENTION_DAYS || 180),
  // v1.1.0: e-mail de contato exibido no Aviso de Privacidade
  CONTACT_EMAIL: process.env.CONTACT_EMAIL || "",
  // v1.1.0: versão do aviso de privacidade aceito no cadastro
  PRIVACY_VERSION: "2026-12",
  APP_VERSION: (() => { try { return require("./package.json").version; } catch (_) { return "dev"; } })()
};

// 📧 [NOVO] Mailer (só inicializa se SMTP estiver configurado)
let mailer = null;
if (CONFIG.SMTP_HOST && CONFIG.SMTP_USER) {
  try {
    const nodemailer = require("nodemailer");
    mailer = nodemailer.createTransport({
      host: CONFIG.SMTP_HOST,
      port: CONFIG.SMTP_PORT,
      secure: CONFIG.SMTP_PORT === 465,
      auth: { user: CONFIG.SMTP_USER, pass: CONFIG.SMTP_PASS }
    });
    console.log(`📧 E-mail: SMTP ${CONFIG.SMTP_HOST} configurado`);
  } catch (e) {
    console.error("[Email] nodemailer não instalado. Rode: npm install nodemailer");
  }
}
async function sendResetEmail(to, link) {
  if (!mailer) {
    // Fallback dev: sem SMTP, o link sai no log do servidor
    console.log(`\n📧 [RECUPERAÇÃO DE SENHA] SMTP não configurado.\n   Link para ${to}:\n   ${link}\n`);
    return false;
  }
  await mailer.sendMail({
    from: CONFIG.SMTP_FROM || CONFIG.SMTP_USER,
    to,
    subject: "Redefinição de senha — Ecoa Saúde",
    html: `<div style="font-family:Arial,sans-serif; max-width:480px; margin:0 auto;">
      <h2 style="color:#0a0a0a;">Redefinição de senha</h2>
      <p>Recebemos um pedido para redefinir a senha da sua conta no <strong>Ecoa Saúde</strong>.</p>
      <p><a href="${link}" style="display:inline-block; background:#0a0a0a; color:#fff; padding:12px 24px; text-decoration:none; border-radius:4px; font-weight:bold;">Criar nova senha</a></p>
      <p style="color:#666; font-size:13px;">O link é válido por <strong>1 hora</strong> e só pode ser usado uma vez.<br>
      Se você não pediu a redefinição, ignore este e-mail — sua senha continua a mesma.</p>
    </div>`
  });
  return true;
}

// 👑 Verifica se o usuário é super admin
function isAdmin(user) {
  return !!user && CONFIG.ADMIN_EMAILS.includes(String(user.email).toLowerCase());
}

app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ extended: true }));
// 🔒 [SEGURANÇA] Upload: máx 80MB, apenas imagem/vídeo
const upload = multer({
  dest: path.join(CONFIG.TEMP_DIR, "uploads"),
  limits: { fileSize: 80 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = /^(image|video)\//.test(file.mimetype || "");
    cb(ok ? null : new Error("Tipo de arquivo não permitido. Envie imagem ou vídeo."), ok);
  }
});

// ══════════════════════════════════════════════════════════
// 🔐 AUTENTICAÇÃO E CONTAGEM DE USO
// ══════════════════════════════════════════════════════════

// Banco SQLite (no Railway, use um Volume montado e defina DB_PATH)
const DB_PATH = process.env.DB_PATH || "./verifacts.db";
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT 'starter',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS usage (
    user_id INTEGER NOT NULL,
    month TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, month)
  );
`);
// 📜 [NOVO] Histórico de buscas POR USUÁRIO (antes era localStorage — compartilhado
// entre contas no mesmo navegador e invisível em outros dispositivos)
db.exec(`CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  type TEXT,
  created_at TEXT NOT NULL
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_history_user ON history (user_id, id DESC)`);
// 📜 [NOVO] Histórico rico: guarda veredito, resumo e o resultado completo
// (compartilhado entre o site e o app; permite reabrir sem gastar crédito)
try { db.exec("ALTER TABLE history ADD COLUMN verdict TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE history ADD COLUMN summary TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE history ADD COLUMN result_json TEXT"); } catch (_) {}
// v1.1.0: consentimento (aviso de privacidade e uso em pesquisa) e identificador de pesquisa por usuário
try { db.exec("ALTER TABLE users ADD COLUMN consent_at TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE users ADD COLUMN consent_version TEXT"); } catch (_) {}
try { db.exec("ALTER TABLE users ADD COLUMN research_consent INTEGER NOT NULL DEFAULT 0"); } catch (_) {}
try { db.exec("ALTER TABLE users ADD COLUMN research_id TEXT"); } catch (_) {}
// v1.1.0: perguntas repetidas ficam contadas no histórico
try { db.exec("ALTER TABLE history ADD COLUMN repeat_count INTEGER NOT NULL DEFAULT 1"); } catch (_) {}
try { db.exec("ALTER TABLE history ADD COLUMN last_checked_at TEXT"); } catch (_) {}
// v1.1.0: registro de pesquisa só com metadados (sem o texto das mensagens), uma linha por verificação,
// inclusive repetições, erros e pedidos de esclarecimento. O vínculo com a pessoa é um identificador
// aleatório (users.research_id) que desaparece quando a conta é excluída.
db.exec(`CREATE TABLE IF NOT EXISTS check_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  research_id TEXT,
  research_consent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  channel TEXT,
  input_type TEXT,
  status TEXT NOT NULL,
  verdict TEXT,
  evidence_level TEXT,
  n_factchecks INTEGER, n_factchecks_relevant INTEGER,
  n_news INTEGER, n_news_relevant INTEGER,
  repeated INTEGER NOT NULL DEFAULT 0,
  downgraded INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  model TEXT, prompt_tokens INTEGER, completion_tokens INTEGER,
  source_errors TEXT,
  error_stage TEXT,
  app_version TEXT
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_check_events_time ON check_events (created_at)`);

// Remove os campos pesados (base64) antes de salvar o resultado no banco
function serializeResultForHistory(result) {
  try {
    const { heatmapBase64, frameBase64s, ...rest } = result || {};
    if (rest.page && rest.page.bodyText) {
      rest.page = { ...rest.page, bodyText: String(rest.page.bodyText).slice(0, 1200) };
    }
    const json = JSON.stringify(rest);
    return json.length > 400000 ? null : json; // proteção contra registros gigantes
  } catch (_) { return null; }
}
const MAX_HISTORY_PER_USER = 20;
function addHistory(userId, text, type, extra) {
  const t = String(text).trim().slice(0, 500);
  if (!t) return { repeated: false };
  const e = extra || {};
  const now = new Date().toISOString();
  // Pergunta repetida: o relatório mais recente substitui o anterior no histórico da pessoa,
  // mas a repetição fica contada (repeat_count), a data da primeira consulta é mantida
  // e cada execução gera uma linha própria em check_events.
  const prev = db.prepare("SELECT id, repeat_count, created_at FROM history WHERE user_id = ? AND text = ?").get(userId, t);
  if (prev) db.prepare("DELETE FROM history WHERE id = ?").run(prev.id);
  db.prepare("INSERT INTO history (user_id, text, type, created_at, verdict, summary, result_json, repeat_count, last_checked_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(userId, t, type || "", prev ? prev.created_at : now,
         e.verdict || null, e.summary ? String(e.summary).slice(0, 500) : null, e.resultJson || null,
         prev ? (prev.repeat_count || 1) + 1 : 1, now);
  // Mantém só os últimos N
  db.prepare(`DELETE FROM history WHERE user_id = ? AND id NOT IN (
    SELECT id FROM history WHERE user_id = ? ORDER BY id DESC LIMIT ?
  )`).run(userId, userId, MAX_HISTORY_PER_USER);
  return { repeated: !!prev };
}
function getHistory(userId) {
  return db.prepare("SELECT id, text, type, verdict, summary, COALESCE(last_checked_at, created_at) AS created_at, created_at AS first_checked_at, repeat_count FROM history WHERE user_id = ? ORDER BY id DESC LIMIT ?").all(userId, MAX_HISTORY_PER_USER);
}
function getHistoryResult(userId, id) {
  const row = db.prepare("SELECT result_json FROM history WHERE user_id = ? AND id = ?").get(userId, id);
  if (!row || !row.result_json) return null;
  try { return JSON.parse(row.result_json); } catch (_) { return null; }
}
function delHistoryItem(userId, id) {
  db.prepare("DELETE FROM history WHERE user_id = ? AND id = ?").run(userId, id);
}
function clearHistory(userId) {
  db.prepare("DELETE FROM history WHERE user_id = ?").run(userId);
}

// 📋 [NOVO] Log de atividades dos usuários (para o painel admin)
db.exec(`CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  email TEXT,
  action TEXT NOT NULL,
  details TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_activity_user ON activity_log (user_id, id DESC)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_activity_action ON activity_log (action, id DESC)`);
// v1.1.0: o IP é guardado só com o prefixo de rede (IPv4 /24, IPv6 /48)
function truncateIp(ip) {
  if (!ip) return null;
  const v4 = String(ip).replace(/^::ffff:/, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) return v4.split(".").slice(0, 3).join(".") + ".0";
  return String(ip).split(":").slice(0, 3).join(":") + "::";
}
function logActivity(userId, email, action, details = "", req = null) {
  try {
    db.prepare("INSERT INTO activity_log (user_id, email, action, details, ip, created_at) VALUES (?,?,?,?,?,?)")
      .run(userId || null, email || null, action, String(details).slice(0, 400), truncateIp(req?.ip), new Date().toISOString());
    // Mantém no máximo os últimos 10.000 registros
    db.prepare("DELETE FROM activity_log WHERE id <= (SELECT COALESCE(MAX(id),0) FROM activity_log) - 10000").run();
  } catch (e) { console.error("[Log]", e.message); }
}
// v1.1.0: retenção por tempo do registro de atividades
function purgeOldActivity() {
  try {
    const cutoff = new Date(Date.now() - CONFIG.ACTIVITY_LOG_RETENTION_DAYS * 86400000).toISOString();
    db.prepare("DELETE FROM activity_log WHERE created_at < ?").run(cutoff);
  } catch (e) { console.error("[Log] retenção:", e.message); }
}
// v1.1.0: migração única — registros antigos perdem o trecho das mensagens e o IP completo
try {
  if (db.pragma("user_version", { simple: true }) < 110) {
    const rows = db.prepare("SELECT id, action, details, ip FROM activity_log").all();
    const upd = db.prepare("UPDATE activity_log SET details = ?, ip = ? WHERE id = ?");
    db.transaction(() => {
      for (const r of rows) {
        let d = r.details || "";
        if (r.action === "verificacao") d = d.split(":")[0].split("|")[0].trim();
        upd.run(d, truncateIp(r.ip), r.id);
      }
    })();
    db.pragma("user_version = 110");
  }
} catch (e) { console.error("[Migração 1.1.0]", e.message); }
purgeOldActivity();
setInterval(purgeOldActivity, 24 * 3600000).unref();

// 🔒 [SEGURANÇA] Store de sessões em SQLite — sem isso o MemoryStore
// perde todas as sessões a cada deploy e vaza memória em produção
db.exec(`CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, sess TEXT NOT NULL, expire INTEGER NOT NULL)`);
class SQLiteSessionStore extends session.Store {
  get(sid, cb) {
    try {
      const row = db.prepare("SELECT sess, expire FROM sessions WHERE sid = ?").get(sid);
      if (!row) return cb(null, null);
      if (row.expire < Date.now()) { db.prepare("DELETE FROM sessions WHERE sid = ?").run(sid); return cb(null, null); }
      cb(null, JSON.parse(row.sess));
    } catch (e) { cb(e); }
  }
  set(sid, sess, cb) {
    try {
      const expire = Date.now() + (sess.cookie?.maxAge || 7 * 24 * 3600 * 1000);
      db.prepare("INSERT OR REPLACE INTO sessions (sid, sess, expire) VALUES (?,?,?)").run(sid, JSON.stringify(sess), expire);
      cb && cb(null);
    } catch (e) { cb && cb(e); }
  }
  destroy(sid, cb) {
    try { db.prepare("DELETE FROM sessions WHERE sid = ?").run(sid); cb && cb(null); } catch (e) { cb && cb(e); }
  }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}
// Limpeza de sessões expiradas a cada hora
setInterval(() => {
  try { db.prepare("DELETE FROM sessions WHERE expire < ?").run(Date.now()); } catch (_) {}
}, 3600000).unref();

// Sessões (no Railway defina SESSION_SECRET nas variáveis de ambiente)
app.set("trust proxy", 1); // necessário atrás do proxy do Railway
// 🔒 [SEGURANÇA] Alertas de configuração insegura em produção
if (process.env.NODE_ENV === "production") {
  if (!process.env.SESSION_SECRET) console.error("⚠️ [SEGURANÇA] SESSION_SECRET não definido em produção — sessões podem ser forjadas!");
  if (!CONFIG.SMTP_HOST) console.warn("⚠️ [Email] SMTP não configurado — links de recuperação de senha sairão apenas nos LOGS do servidor (defina SMTP_HOST/USER/PASS)");
}
app.use(session({
  store: new SQLiteSessionStore(),
  secret: process.env.SESSION_SECRET || "verifacts-dev-secret-mude-em-producao",
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax", // 🔒 proteção CSRF: POSTs de outros sites não enviam o cookie
    maxAge: 7 * 24 * 3600 * 1000, // 7 dias
    secure: process.env.NODE_ENV === "production"
  }
}));

// ── Helpers de usuário ──
function createUser({ name, email, password, consent = false, researchConsent = false }) {
  const hash = bcrypt.hashSync(password, 10);
  const now = new Date().toISOString();
  const stmt = db.prepare("INSERT INTO users (name,email,password_hash,plan,created_at,consent_at,consent_version,research_consent,research_id) VALUES (?,?,?,?,?,?,?,?,?)");
  const info = stmt.run(name.trim(), email.trim().toLowerCase(), hash, "ilimitado", now,
    consent ? now : null, consent ? CONFIG.PRIVACY_VERSION : null, researchConsent ? 1 : 0, crypto.randomUUID());
  return info.lastInsertRowid;
}
// v1.1.0: registra o aceite do aviso de privacidade (contas antigas aceitam no próximo acesso)
function recordConsent(userId, researchConsent) {
  db.prepare("UPDATE users SET consent_at = ?, consent_version = ?, research_consent = ? WHERE id = ?")
    .run(new Date().toISOString(), CONFIG.PRIVACY_VERSION, researchConsent ? 1 : 0, userId);
}
function getResearchInfo(userId) {
  const row = db.prepare("SELECT research_id, research_consent FROM users WHERE id = ?").get(userId);
  if (!row) return { researchId: null, researchConsent: 0 };
  let rid = row.research_id;
  if (!rid) { rid = crypto.randomUUID(); db.prepare("UPDATE users SET research_id = ? WHERE id = ?").run(rid, userId); }
  return { researchId: rid, researchConsent: row.research_consent ? 1 : 0 };
}
function findUserByEmail(email) {
  return db.prepare("SELECT * FROM users WHERE email = ?").get(String(email).trim().toLowerCase());
}
function findUserById(id) {
  return db.prepare("SELECT id,name,email,created_at,consent_at,consent_version,research_consent FROM users WHERE id = ?").get(id);
}
function updateUserName(id, name) {
  db.prepare("UPDATE users SET name = ? WHERE id = ?").run(String(name).trim(), id);
}
function updateUserPassword(id, password) {
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(bcrypt.hashSync(password, 10), id);
}
function getUserWithHash(id) {
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id);
}

// ── Helpers de uso mensal ──
function currentMonth() { return new Date().toISOString().slice(0, 7); } // "2026-07"
function getUsage(userId) {
  const row = db.prepare("SELECT count FROM usage WHERE user_id = ? AND month = ?").get(userId, currentMonth());
  return row ? row.count : 0;
}
// Uso total da conta (contador acumulado, só informativo)
function getTotalUsage(userId) {
  const row = db.prepare("SELECT COALESCE(SUM(count),0) AS c FROM usage WHERE user_id = ?").get(userId);
  return row.c;
}
function incrementUsage(userId) {
  db.prepare(`
    INSERT INTO usage (user_id, month, count) VALUES (?, ?, 1)
    ON CONFLICT(user_id, month) DO UPDATE SET count = count + 1
  `).run(userId, currentMonth());
}
// 🆓 Sem planos e sem limites: o uso é só um contador informativo
function usageInfo(user) {
  return { used: getUsage(user.id), total: getTotalUsage(user.id), unlimited: true };
}
// 🔴 [NOVO] Exclusão de conta (apaga uso + histórico + usuário)
function deleteUser(userId) {
  db.prepare("DELETE FROM usage WHERE user_id = ?").run(userId);
  db.prepare("DELETE FROM history WHERE user_id = ?").run(userId);
  // v1.1.0: apaga também tokens e pedidos de redefinição, e desvincula o registro de atividades
  for (const t of ["api_tokens", "push_tokens", "password_resets"]) {
    try { db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(userId); } catch (_) {}
  }
  try { db.prepare("UPDATE activity_log SET user_id = NULL, email = NULL WHERE user_id = ?").run(userId); } catch (_) {}
  // Com a conta apagada, o research_id deixa de existir e os eventos de pesquisa ficam anônimos
  db.prepare("DELETE FROM users WHERE id = ?").run(userId);
}

// v1.1.0: uma linha por verificação, sem o texto da mensagem
function logCheckEvent({ userId, channel = "web", inputType = "", status = "ok", result = null, repeated = false, durationMs = null, errorStage = null }) {
  try {
    const info = userId ? getResearchInfo(userId) : { researchId: null, researchConsent: 0 };
    const ev = result?.evidence || {};
    const meta = result?.meta || {};
    db.prepare(`INSERT INTO check_events (research_id, research_consent, created_at, channel, input_type, status, verdict, evidence_level,
      n_factchecks, n_factchecks_relevant, n_news, n_news_relevant, repeated, downgraded, duration_ms, model, prompt_tokens,
      completion_tokens, source_errors, error_stage, app_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      info.researchId, info.researchConsent, new Date().toISOString(), channel, inputType || result?.inputType || "", status,
      result?.verdict || null, ev.level || null,
      ev.factChecks ?? null, ev.factChecksRelevant ?? null, ev.news ?? null, ev.newsRelevant ?? null,
      repeated ? 1 : 0, result?.downgraded ? 1 : 0, durationMs ?? meta.timings?.totalMs ?? null,
      meta.model || null, meta.usage?.promptTokens ?? null, meta.usage?.completionTokens ?? null,
      (meta.sourceErrors || []).join(",") || null, errorStage, CONFIG.APP_VERSION);
  } catch (e) { console.error("[check_events]", e.message); }
}

// ── Middleware de proteção ──
// 🔒 [SEGURANÇA] Rate limit simples por IP (anti força-bruta no login/registro)
const rateBuckets = new Map();
function rateLimit(maxAttempts, windowMs) {
  return (req, res, next) => {
    const key = `${req.path}:${req.ip}`;
    const now = Date.now();
    let b = rateBuckets.get(key);
    if (!b || now - b.start > windowMs) { b = { start: now, count: 0 }; rateBuckets.set(key, b); }
    b.count++;
    if (b.count > maxAttempts) {
      const waitMin = Math.ceil((b.start + windowMs - now) / 60000);
      const mode = req.path.includes("register") ? "register" : req.path.includes("esqueci") ? "esqueci" : "login";
      return res.status(429).send(renderAuthPage({ mode, error: `Muitas tentativas. Aguarde ${waitMin} minuto(s) e tente novamente.` }));
    }
    next();
  };
}
// Limpeza periódica dos buckets antigos
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets) if (now - b.start > 30 * 60000) rateBuckets.delete(k);
}, 10 * 60000).unref();

function requireAuth(req, res, next) {
  if (req.session && req.session.userId) {
    const user = findUserById(req.session.userId);
    if (user) {
      req.user = user;
      // v1.1.0: quem ainda não aceitou o aviso de privacidade aceita antes de usar
      if (!user.consent_at && !["/consentimento", "/privacidade", "/logout", "/conta/excluir"].includes(req.path)) return res.redirect("/consentimento");
      return next();
    }
  }
  return res.redirect("/login");
}
async function ensureTempDir() {
  await fs.ensureDir(CONFIG.TEMP_DIR);
  await fs.ensureDir(path.join(CONFIG.TEMP_DIR, "uploads"));
}
function extractUrls(t = "") { return t.match(/https?:\/\/[^\s]+/gi) || []; }
function truncate(t = "", max = 5000) { return !t ? "" : t.length > max ? t.slice(0, max) + "..." : t; }
function safeJsonParse(text, fallback = null) {
  try { return JSON.parse(text); } catch (_) {
    const s = text.indexOf("{"), e = text.lastIndexOf("}");
    if (s !== -1 && e !== -1 && e > s) { try { return JSON.parse(text.slice(s, e + 1)); } catch (_) { return fallback; } }
    return fallback;
  }
}
function normalizeText(t = "") { return String(t).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase(); }
function parseDateSafe(v) { if (!v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d; }
function daysAgo(date) { return Math.floor((Date.now() - date.getTime()) / 86400000); }
function isDynamicClaim(text = "") {
  const t = normalizeText(text);
  return [/pres[oiu]/,/prisao/,/capturad/,/detid/,/morreu/,/morto/,/morte/,/renunci/,/afastad/,/cassad/,/eleito/,/eleicao/,/venceu/,/guerra/,/ataque/,/explos/,/golpe/,/decretou/,/condenad/,/absolvid/,/internad/,/hospitalizad/].some(p => p.test(t));
}
function getSourceDomain(url = "") { try { return new URL(url).hostname.replace(/^www\./, ""); } catch (_) { return ""; } }
function scoreRecency(dv) {
  const d = parseDateSafe(dv); if (!d) return 0;
  const a = daysAgo(d);
  if (a <= 2) return 1.0; if (a <= 7) return 0.9; if (a <= 15) return 0.75;
  if (a <= 30) return 0.6; if (a <= 90) return 0.35; if (a <= 180) return 0.15; return 0.05;
}
function compareByNewestDate(a, b) {
  const da = parseDateSafe(a.reviewDate||a.claimDate||a.pubDate||"")?.getTime()||0;
  const db = parseDateSafe(b.reviewDate||b.claimDate||b.pubDate||"")?.getTime()||0;
  return db - da;
}
async function cleanup(p) { if (!p) return; try { await fs.remove(p); } catch (_) {} }
function escapeHtml(s = "") {
  return String(s).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#039;");
}

// ── AI DETECTION Fallback (Heurística Local) ──
// ========== Triagem heurística v3: 22 indicadores com limiares fixos (NÃO calibrados; ver README) ==========
// Triagem heurística de mídia: ver lib/media-screening.js
const { detectAIInImageFallback } = require("./lib/media-screening");

async function detectAIInImage(imagePath) {
  return await detectAIInImageFallback(imagePath);
}

async function generateHeatmap(imagePath) {
  try {
    const analyzed = await sharp(imagePath)
      .resize(400, 400, { fit: 'inside', withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    
    const { data, info } = analyzed;
    const { width, height, channels } = info;
    const heatmapData = new Uint8ClampedArray(width * height);
    
    const windowSize = 3;
    for (let y = windowSize; y < height - windowSize; y++) {
      for (let x = windowSize; x < width - windowSize; x++) {
        // [v1.0.0] desvio-padrão local dos níveis de cinza (textura), escalado para 0-255
        let sum = 0, sumSq = 0;
        const n = (windowSize * 2 + 1) ** 2;
        for (let dy = -windowSize; dy <= windowSize; dy++) {
          for (let dx = -windowSize; dx <= windowSize; dx++) {
            const idx = ((y + dy) * width + (x + dx)) * channels;
            const gray = (data[idx] + data[idx + 1] + data[idx + 2]) / 3;
            sum += gray; sumSq += gray * gray;
          }
        }
        const mean = sum / n;
        const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
        heatmapData[y * width + x] = Math.min(255, Math.round(std * 4));
      }
    }
    
    const heatmapImage = Buffer.alloc(width * height * 4);
    for (let i = 0; i < heatmapData.length; i++) {
      const value = heatmapData[i] / 255;
      const idx = i * 4;
      
      if (value < 0.5) {
        heatmapImage[idx] = 0;
        heatmapImage[idx + 1] = Math.floor(value * 2 * 255);
        heatmapImage[idx + 2] = 255;
      } else {
        heatmapImage[idx] = Math.floor((value - 0.5) * 2 * 255);
        heatmapImage[idx + 1] = Math.floor((1 - value) * 2 * 255);
        heatmapImage[idx + 2] = 0;
      }
      heatmapImage[idx + 3] = 255;
    }
    
    const heatmapPath = path.join(CONFIG.TEMP_DIR, `heatmap-${Date.now()}.png`);
    await sharp(heatmapImage, { raw: { width, height, channels: 4 } })
      .png()
      .toFile(heatmapPath);
    
    return heatmapPath;
  } catch (e) {
    console.error("Heatmap generation error:", e.message);
    return null;
  }
}

// 🔒 [SEGURANÇA] Bloqueia URLs internas/privadas (proteção SSRF)
function isUrlSafe(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false; // só http/https
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host === "0.0.0.0" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  // IPs privados/reservados: 127.*, 10.*, 192.168.*, 172.16-31.*, 169.254.*, ::1
  if (/^127\.|^10\.|^192\.168\.|^169\.254\.|^0\./.test(host)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
  if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) return false;
  return true;
}

async function scrapeUrl(url) {
  // 🔒 [SEGURANÇA] Proteção SSRF: recusa URLs internas
  if (!isUrlSafe(url)) {
    return { url, title: "URL bloqueada", description: "Este endereço não pode ser analisado por segurança.", bodyText: "URL inválida ou aponta para rede interna.", images: [] };
  }
  // 🔴 DETECÇÃO DE REDES SOCIAIS (Instagram, TikTok, YouTube)
  const instagramRegex = /instagram\.com\/p\/|instagram\.com\/reel\//i;
  const tiktokRegex = /tiktok\.com\/@|vm\.tiktok\.com\/|vt\.tiktok\.com\//i;
  const youtubeRegex = /youtube\.com\/watch|youtu\.be\//i;
  
  if (instagramRegex.test(url)) {
    return {
      url,
      title: "📷 Vídeo do Instagram",
      description: "❌ Não conseguimos acessar vídeos do Instagram (bloqueado por política anti-bot).",
      bodyText: `
⚠️ SOLUÇÃO:
1. Baixe o vídeo usando um app como SnapInsta ou similar
2. Envie o arquivo MP4 anexando no botão + do Ecoa Saúde
3. Nossa IA analisará se é gerado ou real

🎯 Por que não funciona?
Instagram bloqueia bots/scrapers por segurança.
Mas você pode analisar o vídeo como arquivo!
      `.trim()
    };
  }
  
  if (tiktokRegex.test(url)) {
    return {
      url,
      title: "🎬 Vídeo do TikTok",
      description: "❌ Não conseguimos acessar vídeos do TikTok (bloqueado por política anti-bot).",
      bodyText: `
⚠️ SOLUÇÃO:
1. Abra o link no navegador
2. Baixe o vídeo (sem marca d'água se possível)
3. Envie anexando no botão + do Ecoa Saúde

Nossa IA analisará se é gerado com IA ou é real!
      `.trim()
    };
  }
  
  if (youtubeRegex.test(url)) {
    return {
      url,
      title: "🎥 Vídeo do YouTube",
      description: "⚠️ YouTube requer API especial. Tente extrair screenshots ou baixar o vídeo.",
      bodyText: `
OPÇÕES:
1. Tire screenshot de um frame suspeito → Envie como Imagem
2. Baixe o vídeo com yt-dlp → Envie como Vídeo
3. Cole a descrição/comentários → Analisaremos com Fact Check

Nossa IA pode analisar frames ou vídeos baixados!
      `.trim()
    };
  }
  
  // SCRAPING NORMAL para sites regulares
  try {
    const { data } = await axios.get(url, { timeout: 15000, headers: { "User-Agent": "Mozilla/5.0 Verifacts/1.0" } });
    const $ = cheerio.load(data);
    $("script,style,noscript").remove();
    const title = $("title").first().text().trim() || $('meta[property="og:title"]').attr("content") || "";
    const description = $('meta[name="description"]').attr("content") || $('meta[property="og:description"]').attr("content") || "";
    const bodyText = $("p").map((_,el)=>$(el).text().trim()).get().filter(Boolean).join("\n");
    return { url, title, description, bodyText: truncate(bodyText, CONFIG.MAX_SCRAPED_CHARS) };
  } catch (e) {
    return {
      url,
      title: "⚠️ Erro ao acessar URL",
      description: "Não conseguimos acessar este link.",
      bodyText: `Erro: ${e.message || "URL inacessível"}`
    };
  }
}

async function searchFactChecks(query, trace = null) {
  if (!CONFIG.GOOGLE_FACTCHECK_API_KEY || !query?.trim()) return [];
  try {
    const { data } = await axios.get(CONFIG.FACTCHECK_API_URL, {
      params: { key: CONFIG.GOOGLE_FACTCHECK_API_KEY, query, languageCode: "pt-BR", pageSize: 8 }, timeout: 15000
    });
    const fc = (data.claims||[]).map(claim=>({
      text: claim.text||"", claimant: claim.claimant||"", claimDate: claim.claimDate||"",
      reviews: (claim.claimReview||[]).map(r=>({
        publisher: r.publisher?.name||"", title: r.title||"", textualRating: r.textualRating||"",
        url: r.url||"", reviewDate: r.reviewDate||"", domain: getSourceDomain(r.url||""),
        recencyScore: scoreRecency(r.reviewDate||claim.claimDate||"")
      }))
    }));
    for (const f of fc) f.reviews.sort(compareByNewestDate);
    fc.sort((a,b)=>compareByNewestDate(a.reviews[0]||a, b.reviews[0]||b));
    return fc;
  } catch(e) { console.error("Fact Check API:", e.message); if (trace) trace.sourceErrors.push("factcheck"); return []; }
}

// v1.1.0: a consulta curta e a própria alegação (frase) são buscadas em paralelo na Fact Check Tools API:
// as duas juntas acham mais checagens da mesma alegação. Ordem: as achadas pelas duas, depois as da frase, depois as da consulta.
async function searchFactChecksBoth(query, claim, trace = null) {
  const q2 = shortQuery(claim, 30);
  const second = Boolean(q2) && q2.toLowerCase() !== String(query || "").trim().toLowerCase();
  const t1 = newTrace(), t2 = newTrace();
  const [a, b] = await Promise.all([searchFactChecks(query, t1), second ? searchFactChecks(q2, t2) : Promise.resolve([])]);
  const failed = t1.sourceErrors.length > 0 && (!second || t2.sourceErrors.length > 0);
  if (trace && failed) trace.sourceErrors.push("factcheck");
  const key = (fc) => normUrl(fc.reviews?.[0]?.url) || String(fc.text || "").toLowerCase();
  const inA = new Set(a.map(key)), inB = new Set(b.map(key));
  const seen = new Set(), both = [], onlyB = [], onlyA = [];
  for (const fc of [...b, ...a]) {
    const k = key(fc);
    if (seen.has(k)) continue;
    seen.add(k);
    (inA.has(k) && inB.has(k) ? both : inB.has(k) ? onlyB : onlyA).push(fc);
  }
  return [...both, ...onlyB, ...onlyA];
}

async function fetchNewsRss(query, days) {
  const encoded = encodeURIComponent(query);
  const url = `${CONFIG.NEWS_RSS_URL}?q=${encoded}&hl=pt-BR&gl=BR&ceid=BR:pt-419`;
  const { data } = await axios.get(url, { timeout: 15000, headers: { "User-Agent": "Mozilla/5.0 Verifacts/1.0" } });
  const $ = cheerio.load(data, { xmlMode: true });
  const items = [];
  $("item").each((_,el)=>{
    const title=$(el).find("title").first().text().trim();
    const link=$(el).find("link").first().text().trim();
    const pubDate=$(el).find("pubDate").first().text().trim();
    const sourceEl=$(el).find("source").first();
    const source=sourceEl.text().trim();
    const sourceUrl=sourceEl.attr("url")||"";
    const realDomain = sourceUrl ? getSourceDomain(sourceUrl) : getSourceDomain(link);
    if (title&&link) items.push({ title, link, pubDate, source: source||realDomain, sourceDomain: realDomain, recencyScore: scoreRecency(pubDate) });
  });
  return items;
}

async function searchRecentNews(query, trace = null) {
  if (!query?.trim()) return [];
  try {
    const words = query.trim().split(/\s+/).slice(0, 4).join(" ");
    const second = words !== query.trim();
    const [r1, r2] = await Promise.allSettled([
      fetchNewsRss(query, CONFIG.NEWS_LOOKBACK_DAYS),
      second ? fetchNewsRss(words, CONFIG.NEWS_LOOKBACK_DAYS) : Promise.resolve([])
    ]);
    // falha da fonte: todas as buscas feitas falharam
    if (trace && r1.status === "rejected" && (!second || r2.status === "rejected")) trace.sourceErrors.push("news");
    const combined = [
      ...(r1.status === "fulfilled" ? r1.value : []),
      ...(r2.status === "fulfilled" ? r2.value : [])
    ];
    const seen = new Set();
    const unique = combined.filter(item => {
      if (seen.has(item.link)) return false;
      seen.add(item.link);
      return true;
    });
    unique.sort(compareByNewestDate);
    return unique.slice(0, CONFIG.MAX_NEWS_ITEMS);
  } catch(e) { console.error("News:", e.message); if (trace) trace.sourceErrors.push("news"); return []; }
}

// v1.1.0: o modelo recebe só metadados da busca (texto da alegação checada, autor, classificação,
// veículo, título e data; nas notícias, manchete, veículo e data). Os artigos completos não são lidos.
// Cada item tem um identificador estável (F1..F8, N1..N12), usado nas citações e na relevância.
const MAX_FC_TO_MODEL = 8;
const MAX_NEWS_TO_MODEL = 12;
function summarizeFactChecks(fc) {
  if (!fc.length) return "Nenhuma checagem encontrada.";
  return fc.map((item)=>{
    const reviews = item.reviews.length ? item.reviews.slice(0, 3).map(r=>`- ${r.publisher}: ${r.textualRating||"sem rating"} | ${truncate(r.title, 180)||"sem título"} | data: ${r.reviewDate||item.claimDate||"desconhecida"}`).join("\n") : "- Sem reviews";
    return [`[${item.id}]${item.relevance && RELEVANCE_LABELS[item.relevance] ? ` (${RELEVANCE_LABELS[item.relevance]})` : ""}`,`Alegação checada: ${truncate(item.text, 300)||"sem texto"}`,`Autor: ${item.claimant||"desconhecido"}`,`Reviews:`,reviews].join("\n");
  }).join("\n\n");
}
function summarizeRecentNews(items) {
  if (!items.length) return "Nenhuma notícia recente.";
  return items.map((item)=>`[${item.id}]${item.relevance && RELEVANCE_LABELS[item.relevance] ? ` (${RELEVANCE_LABELS[item.relevance]})` : ""} ${truncate(item.title, 220)} | fonte: ${item.source||item.sourceDomain||"desconhecida"} | data: ${item.pubDate||"desconhecida"}`).join("\n");
}

const LLM_SYSTEM_PROMPT = `Você é um verificador de fatos profissional sênior, no padrão das melhores agências brasileiras de checagem (Lupa, Aos Fatos, Comprova).

MÉTODO DE TRABALHO:
1. Identifique a alegação factual central e verificável do conteúdo.
2. Use apenas as evidências fornecidas que tratem desta alegação ou do mesmo tema. Checagens de agências sobre a mesma alegação têm peso MÁXIMO; notícias de veículos jornalísticos estabelecidos têm peso ALTO; itens sobre outras alegações, outros países ou datas que não se aplicam não sustentam o veredito.
3. A ausência de cobertura NÃO é evidência de que a alegação seja falsa: boatos locais muitas vezes não aparecem na imprensa. Sem evidência relevante, o veredito é "nao_verificado".
4. Considere a data atual e priorize evidências recentes, especialmente em temas dinâmicos.
5. Não invente certeza que as evidências não sustentam, mas seja claro quando as evidências relevantes são claras.

QUALIDADE DA ESCRITA (obrigatório):
- Escreva SEMPRE em português do Brasil, com clareza jornalística.
- Seja ESPECÍFICO: cite as fontes, datas e fatos das evidências fornecidas. NUNCA escreva conclusões genéricas como "trate com cautela" ou "verifique as fontes" sem substância.
- Se as evidências conflitam, explique o conflito. Se faltam evidências, diga exatamente o que seria necessário para confirmar.

Responda APENAS com JSON válido, sem markdown.`;

// 🔴 [NOVO] OpenAI GPT (com suporte a imagens/vision)
async function openaiJson({ prompt, images = [] }) {
  // GPT tem 128k de contexto — pode receber muito mais evidência que o Ollama
  const safePrompt = truncate(prompt, 28000);
  const content = [{ type: "text", text: safePrompt }];
  // Imagens em base64 → data URLs (detail: low = mais barato, suficiente para contexto)
  for (const b64 of images.slice(0, 6)) {
    content.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}`, detail: "low" } });
  }
  const payload = {
    model: CONFIG.OPENAI_MODEL,
    response_format: { type: "json_object" },
    temperature: 0.2,   // 🎯 baixa = análises consistentes e factuais
    max_tokens: 2200,   // 🎯 espaço para conclusões detalhadas
    messages: [
      { role: "system", content: LLM_SYSTEM_PROMPT },
      { role: "user", content }
    ]
  };
  const { data } = await axios.post("https://api.openai.com/v1/chat/completions", payload, {
    headers: { "Authorization": `Bearer ${CONFIG.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    timeout: 60000
  }).catch(e => {
    console.error("[OpenAI] Erro:", e.response?.data?.error?.message || e.message);
    return { data: null };
  });
  if (!data) return null;
  return {
    json: safeJsonParse(data?.choices?.[0]?.message?.content || "", null),
    usage: { promptTokens: data?.usage?.prompt_tokens ?? null, completionTokens: data?.usage?.completion_tokens ?? null },
    model: data?.model || CONFIG.OPENAI_MODEL
  };
}

async function ollamaJson({ prompt, images=[] }) {
  // 🔴 [FIX] Proteção: trunca prompts gigantes (evita erro de contexto)
  const safePrompt = truncate(prompt, 12000);
  const payload = {
    model: CONFIG.OLLAMA_MODEL, stream: false, format: "json",
    // 🔴 [FIX] num_ctx maior — o padrão (4096) estourava com notícias + checagens
    options: { num_ctx: 8192 },
    messages: [
      { role:"system", content: LLM_SYSTEM_PROMPT },
      { role:"user", content: safePrompt, images }
    ]
  };
  const { data } = await axios.post(`${CONFIG.OLLAMA_HOST}/api/chat`, payload, { timeout: 120000 }).catch(e => {
    console.error("[Ollama] Erro:", e.response?.data?.error || e.message);
    return { data: null };
  });
  if (!data) return null;
  return {
    json: safeJsonParse(data?.message?.content || "", null),
    usage: { promptTokens: data?.prompt_eval_count ?? null, completionTokens: data?.eval_count ?? null },
    model: `ollama:${CONFIG.OLLAMA_MODEL}`
  };
}

// Roteador de LLM: OpenAI se houver chave, senão Ollama local.
// v1.1.0: uma falha do modelo (rede, cota, resposta inválida) vira erro explícito,
// em vez de um veredito "não verificado" que pareceria resultado de verdade.
class LlmError extends Error { constructor(stage, msg) { super(msg || "Falha no modelo de linguagem"); this.stage = stage; } }
function newTrace() { return { t0: Date.now(), timings: {}, usage: { promptTokens: 0, completionTokens: 0 }, model: null, sourceErrors: [], calls: 0 }; }
async function llmJson(args, trace = null, stage = "llm") {
  const t = Date.now();
  const r = CONFIG.OPENAI_API_KEY ? await openaiJson(args) : await ollamaJson(args);
  if (trace) {
    trace.calls++;
    trace.timings[`${stage}Ms`] = (trace.timings[`${stage}Ms`] || 0) + (Date.now() - t);
    if (r) {
      trace.model = r.model;
      if (r.usage.promptTokens != null) trace.usage.promptTokens += r.usage.promptTokens;
      if (r.usage.completionTokens != null) trace.usage.completionTokens += r.usage.completionTokens;
    }
  }
  if (!r || !r.json || typeof r.json !== "object") throw new LlmError(stage, "O modelo de linguagem não respondeu. Tente de novo em instantes.");
  return r.json;
}
function traceMeta(trace) {
  return {
    model: trace.model || (CONFIG.OPENAI_API_KEY ? CONFIG.OPENAI_MODEL : `ollama:${CONFIG.OLLAMA_MODEL}`),
    timings: { ...trace.timings, totalMs: Date.now() - trace.t0 },
    usage: { ...trace.usage },
    llmCalls: trace.calls,
    sourceErrors: [...new Set(trace.sourceErrors)],
    appVersion: CONFIG.APP_VERSION
  };
}

async function buildClaimQuery(inputText, images=[], trace=null) {
  const r = await llmJson({
    prompt: `Analise o conteúdo abaixo (e imagens, se houver) e extraia:

1. "claim": a alegação factual CENTRAL e verificável, reescrita como uma frase clara e completa (quem, o quê, quando, onde). Se houver várias, escolha a mais importante/verificável. Mantenha o sentido da mensagem: se a pessoa pergunta se X é verdade, a alegação é X, e não a negação de X. Se a mensagem for ambígua, escreva a leitura mais provável como uma frase afirmativa (por exemplo, "A vacina da gripe causa gripe."), nunca um comentário sobre a mensagem; se nenhuma leitura for possível, deixe "".
2. "query": termos de busca de 2 a 6 palavras, em português, usando os NOMES PRÓPRIOS e substantivos que apareceriam em manchetes de notícias sobre isso (nada de palavras vazias como "notícia", "verdade", "aconteceu").
3. "is_dynamic": true se a alegação envolve eventos em andamento, pessoas vivas, política atual, esportes recentes ou qualquer coisa que muda com o tempo; false para fatos históricos/científicos estáveis.
4. "ambiguous": true se a mensagem não traz uma alegação verificável clara: só um tema ou expressão solta (por exemplo, "vacina" ou "chá de boldo"), mais de uma leitura possível, ou uma pergunta aberta que não afirma nada; false se a alegação está clara.
5. "clarification": se "ambiguous" for true, uma pergunta curta, em português simples, que proponha a leitura do item 1 (por exemplo, "Você quer saber se a vacina da gripe causa gripe?"); se não houver leitura possível, pergunte o que a pessoa quer verificar. Se "ambiguous" for false, "".

Retorne JSON: { "claim": "...", "query": "...", "is_dynamic": true, "ambiguous": false, "clarification": "" }

Conteúdo:
${inputText}`,
    images
  }, trace, "extraction");
  return {
    claim: String(r.claim||"").trim(), query: String(r.query||"").trim(),
    isDynamic: typeof r.is_dynamic==="boolean" ? r.is_dynamic : isDynamicClaim(inputText),
    ambiguous: r.ambiguous === true, clarification: String(r.clarification||"").trim()
  };
}

// v1.1.0: modo cego, só para avaliação — remove das checagens a da própria alegação avaliada
function tokenSet(t) {
  return new Set(String(t||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter(w => w.length > 2));
}
function jaccard(a, b) {
  const A = tokenSet(a), B = tokenSet(b);
  if (!A.size || !B.size) return 0;
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}
function normUrl(u) { return String(u||"").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[?#].*$/, "").replace(/\/+$/, ""); }
function applyBlind(factChecks, exclude) {
  if (!exclude) return { kept: factChecks, removed: 0 };
  const urls = new Set((exclude.urls || []).map(normUrl).filter(Boolean));
  const claim = exclude.claim || "";
  const kept = factChecks.filter(fc => {
    if ((fc.reviews || []).some(r => urls.has(normUrl(r.url)))) return false;
    if (claim && jaccard(fc.text, claim) >= (exclude.threshold ?? 0.5)) return false;
    return true;
  });
  return { kept, removed: factChecks.length - kept.length };
}
// Modo cego: também tira as notícias que reproduzem a checagem retirada (título quase igual à alegação,
// ou título de checagem — "é falso", "checagem", "fato ou fake"... — sobre a mesma alegação).
const FACTCHECK_TITLE_RE = /(é falso|e falso|falso que|é fake|#fake|fato ou fake|checagem|verificamos|enganos[oa]|boato|não é verdade|nao e verdade)/i;
function applyBlindNews(news, exclude) {
  if (!exclude || !exclude.claim) return { kept: news, removed: 0 };
  const th = exclude.threshold ?? 0.5;
  const kept = news.filter(n => {
    const j = jaccard(n.title, exclude.claim);
    if (j >= th) return false;
    if (FACTCHECK_TITLE_RE.test(n.title || "") && j >= th / 2) return false;
    return true;
  });
  return { kept, removed: news.length - kept.length };
}

function prepareEvidenceSummary({ factChecks=[], recentNews=[] }) {
  const recent = factChecks.filter(fc=>scoreRecency(fc.reviews[0]?.reviewDate||fc.claimDate)>=0.35);
  const older = factChecks.filter(fc=>!recent.includes(fc));
  return { recentFactChecksText: summarizeFactChecks(recent), allFactChecksText: older.length ? summarizeFactChecks(older) : "", recentNewsText: summarizeRecentNews(recentNews) };
}

const VERDICTS = ["provavelmente_falso", "suspeito", "nao_verificado", "provavelmente_verdadeiro"];
const RELEVANCE = ["mesma_alegacao", "relacionada", "irrelevante"];
const RELEVANCE_LABELS = { mesma_alegacao: "mesma alegação", relacionada: "relacionada", irrelevante: "irrelevante" };
const isRelevant = (lab) => lab === "mesma_alegacao" || lab === "relacionada";
const INSUFFICIENT_SUMMARY = "Não encontramos checagens nem notícias que tratem desta alegação. Por isso, a Ecoa Saúde não emite um veredito.";
const INSUFFICIENT_REPLY = "A busca não encontrou checagens de agências nem notícias que tratem diretamente desta alegação. Isso não quer dizer que ela seja verdadeira ou falsa: boatos locais muitas vezes não aparecem na imprensa. Antes de compartilhar, procure a unidade de saúde, um profissional de saúde ou os canais oficiais do Ministério da Saúde e da secretaria de saúde do seu município.";

// O modelo escreve identificadores e rótulos de vários jeitos ("[F1]", "f 1", "Mesma alegação"...): forma canônica
function normEvidenceId(v) {
  const m = String(v ?? "").toUpperCase().match(/([FN])\s*-?\s*(\d{1,2})/);
  return m ? `${m[1]}${Number(m[2])}` : "";
}
function normRelevance(v) {
  const t = String(v ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z]+/g, "_").replace(/^_+/, "");
  if (/^(mesma|same|identica|equivalente)/.test(t)) return "mesma_alegacao";
  if (/^(irrelevan|nao_relac|nao_relevan|sem_relac|unrelated|not_relevant|outro_assunto)/.test(t)) return "irrelevante";
  if (/^(relacionad|related|relevante|parcial)/.test(t)) return "relacionada";
  return "";
}
function normVerdict(v) {
  const t = String(v ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().replace(/[\s-]+/g, "_");
  return VERDICTS.includes(t) ? t : "";
}
// Aceita {"F1": "relacionada"}, [{"id": "F1", "relevance": "..."}] e variações de nomes de campo
function parseRelevance(raw) {
  const out = new Map();
  const put = (id, lab) => { const i = normEvidenceId(id), l = normRelevance(lab); if (i && l) out.set(i, l); };
  const src = raw && (raw.evidence ?? raw.evidencias ?? raw.relevance ?? raw.relevancia ?? raw.itens ?? raw.items ?? raw);
  if (Array.isArray(src)) {
    for (const e of src) put(e?.id ?? e?.item ?? e?.fonte, e?.relevance ?? e?.relevancia ?? e?.label ?? e?.rotulo ?? e?.classificacao);
  } else if (src && typeof src === "object") {
    for (const [k, v] of Object.entries(src)) put(k, v && typeof v === "object" ? (v.relevance ?? v.relevancia ?? v.label) : v);
  }
  return out;
}
function describeFcItem(fc) {
  const rv = fc.reviews?.[0] || {};
  return `[${fc.id}] Checagem de ${rv.publisher || "agência"} (${fmtDateBr(rv.reviewDate || fc.claimDate) || "sem data"}) sobre a alegação "${truncate(fc.text, 300) || "sem texto"}" — classificação: ${rv.textualRating || "sem classificação"}`;
}
function describeNewsItem(n) {
  return `[${n.id}] Notícia de ${n.source || n.sourceDomain || "veículo"} (${fmtDateBr(n.pubDate) || "sem data"}): "${truncate(n.title, 220)}"`;
}

// Passo 3: relevância de cada item encontrado, numa chamada própria ao modelo
async function labelRelevance({ claim, lines, trace }) {
  const r = await llmJson({ prompt: `ALEGAÇÃO A VERIFICAR: "${claim}"

Os itens abaixo foram encontrados por uma busca automática em checagens de agências e notícias. Para CADA item, diga se ele:
- "mesma_alegacao": trata da mesma alegação ou de uma equivalente, com outras palavras;
- "relacionada": trata do mesmo assunto e ajuda a avaliar a alegação, mas não a examina diretamente;
- "irrelevante": não ajuda a avaliar a alegação (outro assunto, outro país ou outra época sem relação com a alegação, ou só tem palavras em comum).

ITENS:
${lines.join("\n")}

Responda APENAS com JSON, com TODOS os ${lines.length} itens e só estes três valores. Exemplo: {"F1": "mesma_alegacao", "F2": "irrelevante", "N1": "relacionada"}` }, trace, "relevance");
  return parseRelevance(r);
}

async function classifyContent({ contentText, claimText="", images=[], factChecks=[], recentNews=[], claimQuery="", isDynamic=false, trace=null }) {
  // Só os primeiros itens são avaliados; só eles podem ser citados e exibidos.
  const fcShown = factChecks.slice(0, MAX_FC_TO_MODEL);
  const newsShown = recentNews.slice(0, MAX_NEWS_TO_MODEL);
  fcShown.forEach((fc, i) => { fc.id = `F${i + 1}`; });
  newsShown.forEach((n, i) => { n.id = `N${i + 1}`; });
  const claim = String(claimText || "").trim() || truncate(contentText, 600);

  // Passo 3: relevância. Itens irrelevantes (ou sem rótulo) não chegam ao veredito.
  let rel = new Map();
  if (fcShown.length + newsShown.length) {
    rel = await labelRelevance({ claim, lines: [...fcShown.map(describeFcItem), ...newsShown.map(describeNewsItem)], trace });
  }
  fcShown.forEach(fc => { fc.relevance = rel.get(fc.id) || "nao_avaliada"; });
  newsShown.forEach(n => { n.relevance = rel.get(n.id) || "nao_avaliada"; });
  const fcRel = fcShown.filter(fc => isRelevant(fc.relevance));
  const newsRel = newsShown.filter(n => isRelevant(n.relevance));
  const level = fcShown.some(fc => fc.relevance === "mesma_alegacao") ? "checagem_da_alegacao"
    : fcRel.length ? "checagens_relacionadas" : newsRel.length ? "noticias" : "insuficiente";
  const evidence = { level, factChecks: fcShown.length, factChecksRelevant: fcRel.length, news: newsShown.length, newsRelevant: newsRel.length };

  // Sem evidência relevante não há veredito: o modelo nem é consultado (a falta de cobertura não é evidência de falsidade)
  if (!fcRel.length && !newsRel.length) {
    const found = fcShown.length + newsShown.length;
    return { verdict: "nao_verificado", summary: INSUFFICIENT_SUMMARY, reply: INSUFFICIENT_REPLY, downgraded: false, evidence,
      reasons: [{ text: found
        ? `Nenhum dos ${found} itens encontrados (${plural(fcShown.length, "checagem", "checagens")} e ${plural(newsShown.length, "notícia", "notícias")}) trata desta alegação.`
        : "A busca não encontrou checagens nem notícias sobre esta alegação.", sources: [] }] };
  }

  // Passo 4: veredito, só com os itens relevantes
  const ev = prepareEvidenceSummary({ factChecks: fcRel, recentNews: newsRel });
  const r = await llmJson({
    prompt: `DATA ATUAL: ${new Date().toLocaleDateString("pt-BR", { day:"2-digit", month:"long", year:"numeric" })}
CONSULTA PESQUISADA: ${claimQuery||"não informada"}
TEMA DINÂMICO (evento em andamento): ${isDynamic?"SIM — priorize as notícias mais recentes sobre checagens antigas":"não"}

═══ DEFINIÇÃO DOS VEREDITOS ═══
- provavelmente_falso: as evidências abaixo mostram que a alegação é falsa (checagens a classificam, ou uma equivalente, como falsa, ou fontes confiáveis mostram fatos incompatíveis com ela)
- suspeito: as evidências abaixo mostram que a alegação é enganosa: distorce, exagera, tira de contexto ou mistura fatos verdadeiros e falsos
- nao_verificado: as evidências abaixo não bastam para confirmar nem negar a alegação. A ausência de cobertura não é evidência de falsidade.
- provavelmente_verdadeiro: fontes confiáveis e independentes, entre as evidências abaixo, confirmam a alegação

Todos os itens abaixo foram considerados relevantes para a alegação ("mesma alegação" ou "relacionada").
Quando uma agência checou a mesma alegação, siga a classificação dela: "falso" → provavelmente_falso; "enganoso", "distorcido", "exagerado", "impreciso", "sem contexto", "fora de contexto" ou "não é bem assim" → suspeito; "verdadeiro" → provavelmente_verdadeiro. Se as agências discordarem, diga isso nos motivos e escolha suspeito.

═══ FORMATO DA RESPOSTA (JSON) ═══
{
  "verdict": "um dos 4 vereditos",
  "summary": "2-3 frases diretas: o veredito e o motivo principal, citando a evidência mais forte",
  "reasons": [{"text": "motivo ESPECÍFICO, citando o veículo e a data (ex: 'O Estadão noticiou em 05/05/2026 que...')", "sources": ["F1"]}],
  "reply": "Conclusão completa em 4-8 frases: (1) contextualize a alegação; (2) o que as evidências mostram, com fontes e datas; (3) o que permanece incerto, se algo; (4) orientação prática e específica ao leitor. Escreva como o parágrafo final de uma checagem profissional publicada."
}
Regras: escreva de 3 a 5 motivos; cada motivo deve listar em "sources" os ids (F1, N1...) dos itens abaixo que o sustentam. Use só os itens listados.

═══ CONTEÚDO ENVIADO ═══
${contentText}

═══ CHECAGENS DE AGÊNCIAS PUBLICADAS NOS ÚLTIMOS 90 DIAS ═══
${ev.recentFactChecksText}

═══ CHECAGENS DE AGÊNCIAS MAIS ANTIGAS ═══
${ev.allFactChecksText || "Nenhuma."}

═══ NOTÍCIAS ═══
${ev.recentNewsText}`,
    images
  }, trace, "classification");

  // Motivos com as fontes citadas (só ids de itens relevantes); fontes também aceitas no próprio texto ("[F1]")
  const known = new Set([...fcRel, ...newsRel].map(x => x.id));
  const idsIn = (v) => [...new Set((Array.isArray(v) ? v : String(v ?? "").split(/[,;\s]+/)).map(normEvidenceId))].filter(id => known.has(id));
  const reasons = (Array.isArray(r.reasons) ? r.reasons : []).map(x => typeof x === "string"
    ? { text: x.trim(), sources: idsIn(x.match(/\[?[FN]\s*-?\s*\d{1,2}\]?/gi) || []) }
    : { text: String(x?.text || "").trim(), sources: idsIn(x?.sources) }
  ).filter(x => x.text);

  // Passo 5: um veredito diferente de "não verificado" precisa citar ao menos um item relevante
  const verdict = normVerdict(r.verdict) || "nao_verificado";
  const out = {
    verdict,
    summary: String(r.summary || "").trim() || "Não foi possível concluir.",
    reasons,
    reply: String(r.reply || "").trim() || "Não foi possível gerar uma análise completa. Tente novamente.",
    downgraded: false,
    evidence
  };
  if (verdict !== "nao_verificado" && !reasons.some(x => x.sources.length)) {
    out.modelOutput = { verdict, summary: out.summary, reasons: out.reasons, reply: out.reply };
    out.verdict = "nao_verificado";
    out.downgraded = true;
    out.summary = "As fontes encontradas tratam do tema, mas a resposta do modelo não indicou qual delas sustenta o veredito. Por isso, a Ecoa Saúde não emite um veredito.";
    out.reply = INSUFFICIENT_REPLY;
    out.reasons = [{ text: "O veredito proposto não citou nenhuma das fontes relevantes encontradas.", sources: [] }];
  }
  return out;
}

// Busca nas duas fontes em paralelo, com tempo medido e modo cego opcional (avaliação)
// Se o modelo não gerar a consulta, só as primeiras palavras vão para a busca (nunca a mensagem inteira)
function shortQuery(t, n = 8) { return String(t || "").replace(/\s+/g, " ").trim().split(" ").slice(0, n).join(" "); }

async function retrieveEvidence(query, trace, exclude = null, claim = "") {
  const t = Date.now();
  let [factChecks, recentNews] = await Promise.all([searchFactChecksBoth(query, claim, trace), searchRecentNews(query, trace)]);
  trace.timings.retrievalMs = Date.now() - t;
  let blindRemoved = 0, blindRemovedNews = 0;
  if (exclude) {
    const b = applyBlind(factChecks, exclude); factChecks = b.kept; blindRemoved = b.removed;
    const bn = applyBlindNews(recentNews, exclude); recentNews = bn.kept; blindRemovedNews = bn.removed;
  }
  return { factChecks, recentNews, blindRemoved, blindRemovedNews };
}

async function analyzeText(text, opts = {}) {
  const trace = newTrace();
  const ci = await buildClaimQuery(text, [], trace);
  // v1.1.0: mensagem ambígua → a pessoa confirma ou reescreve antes da verificação
  if (ci.ambiguous && !opts.confirmed) {
    return { status:"needs_clarification", inputType:"texto", claimText: ci.claim, clarification: ci.clarification, originalText: text, meta: traceMeta(trace) };
  }
  const query = ci.query||shortQuery(text);
  const { factChecks, recentNews, blindRemoved, blindRemovedNews } = await retrieveEvidence(query, trace, opts.exclude, ci.claim);
  const result = await classifyContent({ contentText:`Texto:\n${text}\n\nAlegação:\n${ci.claim||"não identificada"}`, claimText: ci.claim || text, factChecks, recentNews, claimQuery:query, isDynamic:ci.isDynamic||isDynamicClaim(text), trace });
  return { status:"ok", inputType:"texto", ...result, claimText: ci.claim, extractionAmbiguous: ci.ambiguous, claimQuery:query, factChecks, recentNews, ...(opts.exclude ? { blindRemoved, blindRemovedNews } : {}), meta: traceMeta(trace) };
}
async function analyzeLink(url, opts = {}) {
  const trace = newTrace();
  const page = await scrapeUrl(url);
  const text = `URL: ${page.url}\nTítulo: ${page.title}\nDescrição: ${page.description}\nConteúdo:\n${page.bodyText}`;
  const ci = await buildClaimQuery(text, [], trace);
  const query = ci.query||shortQuery(page.title)||getSourceDomain(url);
  const { factChecks, recentNews, blindRemoved, blindRemovedNews } = await retrieveEvidence(query, trace, opts.exclude, ci.claim);
  const result = await classifyContent({ contentText:`${text}\n\nAlegação:\n${ci.claim||"não identificada"}`, claimText: ci.claim || page.title, factChecks, recentNews, claimQuery:query, isDynamic:ci.isDynamic||isDynamicClaim(text), trace });
  return { status:"ok", inputType:"link", ...result, page, claimText: ci.claim, claimQuery:query, factChecks, recentNews, ...(opts.exclude ? { blindRemoved, blindRemovedNews } : {}), meta: traceMeta(trace) };
}
async function imageToBase64(p) { return (await fs.readFile(p)).toString("base64"); }
async function analyzeImage(imagePath, caption="") {
  const trace = newTrace();
  // v1.1.0: a triagem heurística não é validada; sem rótulo nem escore na interface.
  // Os valores brutos só são calculados e devolvidos (pela API) com MEDIA_SCREENING_RESEARCH=true.
  const mediaScreening = CONFIG.MEDIA_SCREENING_RESEARCH ? screeningForResearch(await detectAIInImage(imagePath)) : null;
  const heatmapPath = await generateHeatmap(imagePath);
  const heatmapBase64 = heatmapPath ? await imageToBase64(heatmapPath) : null;
  if (heatmapPath) await cleanup(heatmapPath);

  const b64 = await imageToBase64(imagePath);
  const ci = await buildClaimQuery(`Legenda: ${caption||"sem legenda"}`, [b64], trace);
  const query = ci.query||shortQuery(caption)||"imagem";
  const { factChecks, recentNews } = await retrieveEvidence(query, trace, null, ci.claim);
  const result = await classifyContent({ contentText:`Legenda: ${caption||"sem legenda"}\n\nAlegação:\n${ci.claim||"não identificada"}`, claimText: ci.claim || caption, images:[b64], factChecks, recentNews, claimQuery:query, isDynamic:ci.isDynamic||isDynamicClaim(caption), trace });
  return { status:"ok", inputType:"imagem", ...result, claimText: ci.claim, claimQuery:query, factChecks, recentNews, heatmapBase64, ...(mediaScreening ? { mediaScreening } : {}), meta: traceMeta(trace) };
}
// Valores brutos da triagem, sem rótulo categórico, para pesquisa
function screeningForResearch(d) {
  if (!d) return null;
  return {
    uncalibrated: true,
    heuristicScore: d.aiProbability,
    indicators: Object.entries(d.techniques || {}).map(([k, v]) => ({ name: k, value: v?.value ?? null, threshold: v?.threshold ?? null, fired: (v?.score || 0) > 0 }))
  };
}
async function runFfmpeg(args) { return execFileAsync(ffmpegPath, args); }
async function extractFrames(videoPath, outputDir) {
  await fs.ensureDir(outputDir);
  // 🔴 [FIX] Forçar autorotação dos metadados (vídeos verticais de celular)
  // ffmpeg aplica rotação automática quando processa via filter
  await runFfmpeg([
    "-y",
    "-i", videoPath,
    "-vf", `fps=1/${CONFIG.FRAME_INTERVAL_SECONDS}`,
    "-frames:v", String(CONFIG.MAX_VIDEO_FRAMES),
    "-q:v", "2",
    path.join(outputDir, "frame-%03d.jpg")
  ]);
  return (await fs.readdir(outputDir)).filter(f=>f.endsWith(".jpg")).sort().map(f=>path.join(outputDir,f));
}

// 🔴 [NOVO] Fallback graceful se ffmpeg não estiver disponível
async function extractFramesSafe(videoPath, outputDir) {
  try {
    return await extractFrames(videoPath, outputDir);
  } catch (e) {
    console.error("[Vídeo] FFmpeg não disponível:", e.message);
    // Retornar array vazio para indicar falha
    return [];
  }
}
async function extractAudio(videoPath, audioPath) {
  try { await runFfmpeg(["-y","-i",videoPath,"-vn","-acodec","pcm_s16le","-ar","16000","-ac","1",audioPath]); return true; }
  catch(e) { console.error("Áudio:",e.message); return false; }
}
async function transcribeWithWhisper(audioPath) {
  if (!CONFIG.WHISPER_COMMAND||!CONFIG.WHISPER_MODEL) return "";
  const { v4:uuidv4 } = require("uuid");
  const outputBase = path.join(CONFIG.TEMP_DIR,`whisper-${uuidv4()}`);
  try {
    await execFileAsync(CONFIG.WHISPER_COMMAND,["-m",CONFIG.WHISPER_MODEL,"-f",audioPath,"-otxt","-of",outputBase],{timeout:120000});
    const txtPath = `${outputBase}.txt`;
    if (await fs.pathExists(txtPath)) { const t=await fs.readFile(txtPath,"utf8"); await cleanup(txtPath); return truncate(t.trim(),4000); }
    return "";
  } catch(e) { console.error("Whisper:",e.message); return ""; }
}
async function analyzeVideo(videoPath, caption="") {
  const trace = newTrace();
  const { v4:uuidv4 } = require("uuid");
  const framesDir = path.join(CONFIG.TEMP_DIR,`frames-${uuidv4()}`);
  const audioPath = path.join(CONFIG.TEMP_DIR,`audio-${uuidv4()}.wav`);
  try {
    // 🔴 [NOVO] Usar extractFramesSafe para graceful fallback
    const framePaths = await extractFramesSafe(videoPath, framesDir);
    const frameAnalyses = [];
    const frameBase64s = [];
    
    if (framePaths.length === 0) {
      // FFmpeg não disponível - retornar análise sem frames
      console.log("[Vídeo] FFmpeg não disponível. Retornando análise básica.");
      const ctx = `Legenda: ${caption||"sem legenda"}\nTranscrição: indisponível (ffmpeg não instalado)`;
      const query = caption||"video";
      const { factChecks, recentNews } = await retrieveEvidence(query, trace, null, ci.claim);
      const result = await classifyContent({ contentText:`${ctx}\n\nAlegação: não identificada`, claimText: caption, images:[], factChecks, recentNews, claimQuery:query, isDynamic:isDynamicClaim(ctx), trace });
      return { 
        status:"ok",
        meta: traceMeta(trace),
        inputType:"video", 
        ...result, 
        transcript:"[FFmpeg não instalado - análise básica]", 
        claimQuery:query, 
        factChecks, 
        recentNews, 
        frameAnalyses:[], 
        frameBase64s:[],
        ffmpegAvailable: false
      };
    }
    
    for (let i = 0; i < framePaths.length; i++) {
      if (CONFIG.MEDIA_SCREENING_RESEARCH) frameAnalyses.push({ frameNum: i + 1, ...screeningForResearch(await detectAIInImage(framePaths[i])) });
      frameBase64s.push(await imageToBase64(framePaths[i]));
    }
    
    let transcript="";
    if (await extractAudio(videoPath,audioPath)) transcript = await transcribeWithWhisper(audioPath);
    const ctx=`Legenda: ${caption||"sem legenda"}\nTranscrição: ${transcript||"indisponível"}`;
    const ci = await buildClaimQuery(ctx, frameBase64s, trace);
    const query = ci.query||shortQuery(caption)||shortQuery(transcript)||"video";
    const { factChecks, recentNews } = await retrieveEvidence(query, trace, null, ci.claim);
    const result = await classifyContent({ contentText:`${ctx}\n\nAlegação:\n${ci.claim||"não identificada"}`, claimText: ci.claim || caption, images:frameBase64s, factChecks, recentNews, claimQuery:query, isDynamic:ci.isDynamic||isDynamicClaim(ctx), trace });
    return { status:"ok", inputType:"video", ...result, claimText: ci.claim, transcript, claimQuery:query, factChecks, recentNews, framesAnalyzed: framePaths.length, ...(frameAnalyses.length ? { frameAnalyses } : {}), frameBase64s, ffmpegAvailable: true, meta: traceMeta(trace) };
  } finally { await cleanup(framesDir); await cleanup(audioPath); }
}

const MEDIA_NOTE = "A Ecoa Saúde não determina se uma imagem foi gerada por inteligência artificial. Uma imagem gerada por IA não é necessariamente desinformação, e uma foto autêntica pode acompanhar uma alegação falsa. Por isso, o relatório avalia a alegação que acompanha a imagem.";
const MEDIA_NOTE_VIDEO = "A Ecoa Saúde não determina se um vídeo foi gerado ou alterado por inteligência artificial. Um vídeo gerado por IA não é necessariamente desinformação, e um vídeo autêntico pode acompanhar uma alegação falsa. Por isso, o relatório avalia a alegação que acompanha o vídeo.";
const EVIDENCE_LEVEL_LABELS = {
  checagem_da_alegacao: "Há checagem desta alegação",
  checagens_relacionadas: "Há checagens de alegações parecidas",
  noticias: "Há só notícias sobre o tema",
  insuficiente: "Evidência insuficiente"
};
function fmtDateBr(d) { const t = Date.parse(d || ""); return isNaN(t) ? "" : new Date(t).toLocaleDateString("pt-BR"); }
function plural(n, um, varios) { return `${n} ${n === 1 ? um : varios}`; }

function formatResultHtml(result) {
  const vm = {
    provavelmente_falso:      { label:"PROVAVELMENTE FALSO",      cls:"vf" },
    suspeito:                 { label:"SUSPEITO",                 cls:"vs" },
    nao_verificado:           { label:"NÃO VERIFICADO",           cls:"vn" },
    provavelmente_verdadeiro: { label:"PROVAVELMENTE VERDADEIRO", cls:"vt" }
  };
  const v = vm[result.verdict] || { label: String(result.verdict || "").toUpperCase(), cls:"vn" };
  const ts = new Date().toLocaleString("pt-BR",{dateStyle:"short",timeStyle:"short"});
  const typeLabel = { texto:"TEXTO", link:"LINK", imagem:"IMAGEM", video:"VÍDEO" }[result.inputType] || String(result.inputType || "").toUpperCase();
  const isNew = !!result.evidence; // relatórios gerados a partir da versão 1.1.0

  const fcAll = result.factChecks || [];
  const newsAll = result.recentNews || [];
  const byId = new Map();
  for (const fc of fcAll) if (fc.id) byId.set(fc.id, { kind: "fc", item: fc });
  for (const n of newsAll) if (n.id) byId.set(n.id, { kind: "news", item: n });
  const relTag = (lab) => lab === "mesma_alegacao" ? `<span class="rel-tag rel-same">Mesma alegação</span>`
    : lab === "relacionada" ? `<span class="rel-tag rel-rel">Alegação relacionada</span>` : "";

  // Descrição da evidência disponível (substitui a antiga "confiança" em porcentagem)
  let evidenceRight = "";
  if (isNew) {
    const e = result.evidence;
    evidenceRight = `<div class="verdict-right">
      <div class="ev-level">${escapeHtml(EVIDENCE_LEVEL_LABELS[e.level] || "")}</div>
      <div class="ev-counts">Checagens relevantes: ${e.factChecksRelevant} de ${e.factChecks}<br>Notícias relevantes: ${e.newsRelevant} de ${e.news}</div>
    </div>`;
  }

  // Fundamentos, cada um com as fontes que cita
  const srcChip = (id) => {
    const ref = byId.get(id);
    if (!ref) return "";
    const it = ref.item;
    if (ref.kind === "fc") {
      const r0 = (it.reviews || [])[0] || {};
      return `<a class="src-chip" href="${escapeHtml(r0.url || "#")}" target="_blank" rel="noopener noreferrer">${escapeHtml(id)} · ${escapeHtml(r0.publisher || "checagem")}${r0.reviewDate ? ", " + fmtDateBr(r0.reviewDate) : ""}</a>`;
    }
    return `<a class="src-chip" href="${escapeHtml(it.link || "#")}" target="_blank" rel="noopener noreferrer">${escapeHtml(id)} · ${escapeHtml(it.source || it.sourceDomain || "notícia")}${it.pubDate ? ", " + fmtDateBr(it.pubDate) : ""}</a>`;
  };
  const reasonsArr = (result.reasons || []).map(x => typeof x === "string" ? { text: x, sources: [] } : x);
  const reasons = reasonsArr.map((r, i) =>
    `<div class="reason-row"><span class="reason-i">${String(i + 1).padStart(2, "0")}</span><span class="reason-t">${escapeHtml(r.text || "")}${(r.sources || []).length ? `<span class="src-chips">${r.sources.map(srcChip).join("")}</span>` : ""}</span></div>`
  ).join("") || `<div class="reason-row"><span class="reason-i">—</span><span class="reason-t">Sem detalhes adicionais.</span></div>`;

  // Checagens: só as relevantes (as demais ficam ocultas, com aviso)
  const fcVisible = isNew ? fcAll.filter(fc => fc.id && isRelevant(fc.relevance)) : fcAll.slice(0, 3);
  const fcHidden = isNew ? fcAll.filter(fc => fc.id && !isRelevant(fc.relevance)).length : 0;
  const checks = fcVisible.map(fc => {
    const r = fc.reviews?.[0];
    if (!r) return `<div class="src-item"><span class="src-pub">FONTE</span><span class="src-text">${escapeHtml(fc.text || "")}</span></div>`;
    return `<div class="src-item">
      <div class="src-row"><span class="src-pub">${fc.id ? escapeHtml(fc.id) + " · " : ""}${escapeHtml(r.publisher || "FONTE")}</span><span class="src-rating">${escapeHtml(r.textualRating || "—")}</span></div>
      ${relTag(fc.relevance)}
      <span class="src-text">${escapeHtml(r.title || fc.text || "")}</span>
      ${r.reviewDate ? `<span class="src-date">Publicada em ${fmtDateBr(r.reviewDate)}</span>` : ""}
      <a class="src-link" href="${escapeHtml(r.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.url)}</a>
    </div>`;
  }).join("") || `<div class="empty-msg">Nenhuma checagem relevante encontrada.</div>`;
  const hiddenFcNote = fcHidden ? `<div class="hidden-note">${fcHidden === 1 ? "1 checagem sem relação com esta alegação foi ocultada." : `${fcHidden} checagens sem relação com esta alegação foram ocultadas.`}</div>` : "";

  // Notícias: só as relevantes
  const newsItems = isNew ? newsAll.filter(n => n.id && isRelevant(n.relevance)) : newsAll;
  const newsHidden = isNew ? newsAll.filter(n => n.id && !isRelevant(n.relevance)).length : 0;
  const totalNews = newsItems.length;
  const newsCards = newsItems.map((item) => {
    const domain = item.sourceDomain || "";
    const faviconUrl = domain ? `https://icons.duckduckgo.com/ip3/${domain}.ico` : "";
    const pubFormatted = fmtDateBr(item.pubDate);
    const initials = (item.source || domain || "?").slice(0, 2).toUpperCase();
    return `<div class="news-slide">
      <div class="news-header">
        <div class="news-favicon-wrap">
          ${faviconUrl ? `<img class="news-favicon" src="${faviconUrl}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">` : ""}
          <div class="news-favicon-fallback" style="display:${faviconUrl ? "none" : "flex"}">${initials}</div>
        </div>
        <span class="src-pub">${item.id ? escapeHtml(item.id) + " · " : ""}${escapeHtml(item.source || domain || "FONTE")}</span>
        <span class="src-rating">${pubFormatted}</span>
      </div>
      ${relTag(item.relevance)}
      <span class="news-title">${escapeHtml(item.title)}</span>
      <a class="news-readlink" href="${escapeHtml(item.link)}" target="_blank" rel="noopener noreferrer">Ler notícia <span style="font-size:13px;">→</span></a>
    </div>`;
  }).join("");
  const showArrows = totalNews > 3;
  const news = totalNews ? `
    <div class="carousel-outer">
      <div class="carousel-viewport">
        <div class="carousel-track" id="news-track">${newsCards}</div>
      </div>
      <div class="carousel-nav">
        <div class="carousel-dots" id="news-dots">
          ${newsItems.map((_, i) => `<button class="c-dot${i === 0 ? " active" : ""}" onclick="newsGoTo(${i})" aria-label="Notícia ${i + 1}"></button>`).join("")}
        </div>
        ${showArrows ? `<div class="carousel-arrows">
          <button class="carousel-btn" id="carousel-prev" onclick="newsCarousel(-1)" aria-label="Anterior">&#8592;</button>
          <button class="carousel-btn" id="carousel-next" onclick="newsCarousel(1)" aria-label="Próximo">&#8594;</button>
        </div>` : ""}
      </div>
    </div>` : `<div class="empty-msg">Nenhuma notícia relevante encontrada.</div>`;
  const hiddenNewsNote = newsHidden ? `<div class="hidden-note">${newsHidden === 1 ? "1 notícia sem relação com esta alegação foi ocultada." : `${newsHidden} notícias sem relação com esta alegação foram ocultadas.`}</div>` : "";

  // Imagem ou vídeo: sem rótulo nem escore de "IA"
  let mediaBlock = "";
  if (result.inputType === "imagem") {
    mediaBlock = `<div class="media-block">
      <div class="block-label">IMAGEM ENVIADA</div>
      ${result.heatmapBase64 ? `<img class="texture-map" src="data:image/png;base64,${result.heatmapBase64}" alt="Mapa de textura local da imagem enviada">
      <div class="media-cap">Mapa de textura local: mostra onde a imagem tem mais ou menos variação (azul, regiões lisas; vermelho, regiões com muita textura). Ele não indica como a imagem foi criada.</div>` : ""}
      <div class="media-note">${escapeHtml(MEDIA_NOTE)}</div>
    </div>`;
  } else if (result.inputType === "video") {
    const nFrames = result.framesAnalyzed || (result.frameBase64s || []).length || 0;
    mediaBlock = `<div class="media-block">
      <div class="block-label">VÍDEO ENVIADO</div>
      <div class="media-cap">${result.ffmpegAvailable === false ? "Os quadros do vídeo não puderam ser extraídos; a verificação usou só a legenda." : `${plural(nFrames, "quadro analisado", "quadros analisados")}${result.transcript ? ", com transcrição do áudio" : ""}.`}</div>
      <div class="media-note">${escapeHtml(MEDIA_NOTE_VIDEO)}</div>
    </div>`;
  }

  const claimBlock = result.claimText ? `<div class="claim-block">
    <div class="block-label">ALEGAÇÃO VERIFICADA</div>
    <p class="claim-text">${escapeHtml(result.claimText)}</p>
    <div class="claim-hint">Se não era isso que você queria saber, escreva a pergunta de novo, com mais detalhes.</div>
  </div>` : "";
  const downNote = result.downgraded ? `<div class="down-note">O modelo chegou a propor outro veredito, mas nenhuma das fontes citadas tratava desta alegação. Por isso, o resultado é "não verificado".</div>` : "";
  const errs = result.meta?.sourceErrors || [];
  const errNote = errs.length ? `<div class="down-note">Não foi possível consultar ${errs.map(e => e === "factcheck" ? "as checagens de fatos" : "as notícias").join(" nem ")} agora; o resultado pode estar incompleto.</div>` : "";

  return `<div class="result-wrap">

  <div class="r-meta">
    <span class="r-tag">${typeLabel}</span>
    <span class="r-ts">${ts}</span>
    <span class="r-query">${escapeHtml(result.claimQuery || "—")}</span>
  </div>

  ${mediaBlock}
  ${claimBlock}

  <div class="verdict-block ${v.cls}">
    <div class="verdict-left">
      <div class="verdict-label">${v.label}</div>
      <div class="verdict-summary">${escapeHtml(result.summary || "")}</div>
    </div>
    ${evidenceRight}
  </div>
  ${downNote}${errNote}

  <div class="reply-block">
    <div class="block-label">CONCLUSÃO</div>
    <p class="reply-text">${escapeHtml(result.reply || "")}</p>
  </div>

  <div class="two-col">
    <div>
      <div class="block-label">FUNDAMENTOS</div>
      <div class="reasons-list">${reasons}</div>
    </div>
    <div>
      <div class="block-label">CHECAGENS</div>
      <div class="src-list">${checks}</div>
      ${hiddenFcNote}
    </div>
  </div>

  <div>
    <div class="block-label">NOTÍCIAS</div>
    ${news}
    ${hiddenNewsNote}
  </div>

  ${result.page ? `<div><div class="block-label">PÁGINA ANALISADA</div>
    <div class="src-item"><div class="src-row"><span class="src-pub">${escapeHtml(result.page.title || "")}</span></div>
    <span class="src-text">${escapeHtml(result.page.description || "")}</span>
    <a class="src-link" href="${escapeHtml(result.page.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(result.page.url)}</a></div></div>` : ""}

  ${result.transcript ? `<div><div class="block-label">TRANSCRIÇÃO</div><div class="transcript">${escapeHtml(result.transcript)}</div></div>` : ""}

  <div class="disclaimer">Verificação automática, feita por um modelo de linguagem a partir das fontes listadas, e que pode errar. Confira as fontes antes de compartilhar.</div>
</div>`;
}

// v1.1.0: mensagem ambígua — a pessoa confirma a alegação ou reescreve
function formatClarificationHtml(result) {
  return `<div class="result-wrap"><div class="clarify-block">
    <div class="block-label">ANTES DE VERIFICAR</div>
    ${result.originalText ? `<p class="clarify-orig">Você escreveu: “${escapeHtml(truncate(result.originalText, 200))}”</p>` : ""}
    <p class="clarify-q">${escapeHtml(result.clarification || "Sua mensagem pode ter mais de um sentido. É isto que você quer verificar?")}</p>
    ${result.claimText ? `<p class="clarify-claim">Entendi assim: <strong>${escapeHtml(result.claimText)}</strong></p>
    <form method="post" action="/analyze-text" class="clarify-form" onsubmit="if (window.ecoaShowPending) window.ecoaShowPending(this.content.value, '');">
      <input type="hidden" name="content" value="${escapeHtml(result.claimText)}">
      <input type="hidden" name="confirmed" value="1">
      <button type="submit" class="clarify-btn">Sim, verificar isso</button>
    </form>` : ""}
    <p class="clarify-hint">Se não for isso, escreva de novo, com mais detalhes, no campo abaixo.</p>
  </div></div>`;
}

// v1.1.0: aviso de privacidade e consentimento
const PRIVACY_SECTIONS = [
  ["Quem somos", `A Ecoa Saúde é uma ferramenta gratuita e de código aberto para verificar alegações sobre saúde, desenvolvida em um projeto de pesquisa do Programa de Pós-Graduação em Engenharia Elétrica da Universidade Federal do Pará (UFPA) com parceiros. Contato: ${CONFIG.CONTACT_EMAIL || "o e-mail de suporte indicado no repositório do projeto"}.`],
  ["O que guardamos", "Nome, e-mail e data de cadastro; a senha, só em forma de hash (bcrypt); as mensagens, links e arquivos que você envia para verificação e os relatórios gerados (as 20 verificações mais recentes ficam no seu histórico; imagens e vídeos são apagados logo após a análise); um registro de acessos e ações, sem o conteúdo das mensagens e com o endereço IP reduzido, mantido por até 180 dias; e um registro de cada verificação só com metadados (data, tipo, veredito, número de fontes, tempo e custo), ligado a um identificador aleatório."],
  ["Para que usamos", "Para prestar o serviço (verificar e guardar o seu histórico), proteger a ferramenta contra abuso e melhorá-la. Se você autorizar, as suas perguntas também podem ser usadas em pesquisas sobre desinformação em saúde, sempre divulgadas de forma agregada, sem identificar ninguém."],
  ["Com quem compartilhamos", "Para gerar o relatório, enviamos ao provedor do modelo de linguagem (a OpenAI, quando configurada, ou um modelo executado no próprio servidor) o texto da mensagem, o conteúdo da página do link, a imagem ou os quadros do vídeo e a transcrição do áudio, junto com as fontes encontradas. Não enviamos o seu nome, o seu e-mail nem o seu IP. Ao Google enviamos apenas uma consulta de busca curta (em geral de 2 a 6 palavras, no máximo 8) gerada a partir da mensagem (Fact Check Tools e Google Notícias). Cada provedor trata esses dados segundo a sua própria política. Não vendemos dados."],
  ["Seus direitos", "Você pode apagar itens do histórico ou o histórico inteiro, mudar a autorização de uso em pesquisa a qualquer momento (em Minha conta) e excluir a conta. A exclusão apaga os dados da conta, o histórico e os tokens de acesso; o registro de acessos e os eventos de verificação deixam de ter qualquer vínculo com você. Para outros pedidos previstos na Lei Geral de Proteção de Dados (LGPD), escreva para o contato acima."],
  ["Limites da ferramenta", "Os vereditos são automáticos, gerados por um modelo de linguagem a partir das fontes encontradas, e podem errar. A Ecoa Saúde não determina se uma imagem foi gerada por inteligência artificial e não substitui a orientação de profissionais de saúde."]
];
function renderPrivacyPage() {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Aviso de Privacidade · Ecoa Saúde</title><link rel="icon" href="${ECOA_FAVICON}">${ECOA_FONTS}
<style>
  body { font-family:'Figtree',system-ui,sans-serif; color:#1F242C; background:#fff; margin:0; line-height:1.6; -webkit-font-smoothing:antialiased; }
  main { max-width:720px; margin:0 auto; padding:40px 22px 60px; }
  h1 { font-size:28px; margin:0 0 6px; } .ver { color:#6B7280; font-size:14px; margin-bottom:28px; }
  h2 { font-size:18px; margin:26px 0 6px; color:#2560CC; } p { font-size:16px; margin:0; }
  a { color:#2560CC; }
</style></head><body><main>
  <h1>Aviso de Privacidade</h1>
  <div class="ver">Ecoa Saúde · versão ${CONFIG.PRIVACY_VERSION}</div>
  ${PRIVACY_SECTIONS.map(([t, p]) => `<h2>${escapeHtml(t)}</h2><p>${escapeHtml(p)}</p>`).join("\n  ")}
  <p style="margin-top:32px;"><a href="/">Voltar</a></p>
</main></body></html>`;
}
function consentBoxes(researchChecked = false) {
  return `<label class="consent-row"><input type="checkbox" name="consent" value="1" required>
      <span>Li e aceito o <a href="/privacidade" target="_blank" rel="noopener">Aviso de Privacidade</a>.</span></label>
    <label class="consent-row"><input type="checkbox" name="research" value="1"${researchChecked ? " checked" : ""}>
      <span>Autorizo o uso das minhas perguntas, sem identificação, em pesquisas sobre desinformação em saúde (opcional).</span></label>`;
}
function renderConsentPage(user, error = "") {
  const already = !!user.consent_at;
  const content = `
  <div class="card">
    <div class="card-title">Privacidade e consentimento</div>
    ${error ? `<div style="background:rgba(239,83,87,.1); border:1px solid rgba(239,83,87,.35); color:#B71C1C; padding:10px 14px; border-radius:12px; margin-bottom:14px;">${escapeHtml(error)}</div>` : ""}
    <p style="margin-bottom:14px;">${already ? `Você aceitou o Aviso de Privacidade (versão ${escapeHtml(user.consent_version || "")}). Aqui você pode mudar a autorização de uso em pesquisa.` : "Antes de continuar, leia o Aviso de Privacidade. Ele explica o que a Ecoa Saúde guarda, o que é enviado aos provedores de modelo de linguagem e de busca, e os seus direitos."}</p>
    <form method="post" action="/consentimento">
      ${consentBoxes(!!user.research_consent)}
      <button class="btn" type="submit" style="margin-top:14px;">${already ? "Salvar" : "Continuar"}</button>
    </form>
  </div>
  <style>.consent-row { display:flex; gap:10px; align-items:flex-start; font-size:15px; margin:10px 0; line-height:1.45; } .consent-row input { margin-top:4px; width:18px; height:18px; flex-shrink:0; }</style>`;
  return renderSubPage("Privacidade", content, user);
}

function renderAuthPage({ mode = "login", error = "", email = "", name = "", notice = "", token = "" }) {
  const isLogin = mode === "login";
  const isEsqueci = mode === "esqueci";
  const isRedefinir = mode === "redefinir";
  const titles = { login: "Entrar", register: "Criar conta", esqueci: "Recuperar senha", redefinir: "Nova senha" };
  const pageTitle = titles[mode] || "Entrar";
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${pageTitle} · Ecoa Saúde</title>
  <link rel="icon" href="${ECOA_FAVICON}">
  ${ECOA_FONTS}
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #FFFFFF; color: #1F242C;
      font-family: 'Figtree', system-ui, sans-serif;
      min-height: 100vh; display: flex; align-items: center; justify-content: center;
      padding: 20px; -webkit-font-smoothing: antialiased;
    }
    .auth-card { width: 100%; max-width: 400px; }
    .auth-brand { display: flex; flex-direction: column; align-items: center; gap: 12px; margin-bottom: 8px; }
    .auth-logo { font-size: 30px; font-weight: 800; letter-spacing: -0.02em; line-height: 1; }
    .auth-logo .wm-a { color: #D8282E; } .auth-logo .wm-b { color: #2560CC; }
    .auth-sub { text-align: center; font-size: 15px; color: #4A5260; margin-bottom: 28px; }
    .auth-box { background: #FFFFFF; border: 1px solid #E6E8EC; border-radius: 22px; padding: 28px 26px; box-shadow: 0 1px 2px rgba(16,24,40,.04), 0 12px 32px rgba(16,24,40,.07); }
    .f { margin-bottom: 14px; }
    .f label { display: block; font-size: 13.5px; font-weight: 600; color: #4A5260; margin-bottom: 6px; }
    .f input {
      width: 100%; background: #F3F5F8; border: 1px solid #E3E6EB; border-radius: 14px;
      color: #0F1217; font-family: inherit; font-size: 16px;
      padding: 12px 14px; outline: none; transition: border-color .15s, box-shadow .15s;
    }
    .f input::placeholder { color: #6B7280; }
    .f input:focus { border-color: #2560CC; box-shadow: 0 0 0 3px rgba(37,96,204,.16); }
    .auth-btn {
      width: 100%; margin-top: 8px; padding: 13px;
      background: #2560CC; color: #fff; border: none; border-radius: 999px;
      font-family: inherit; font-size: 16px; font-weight: 700; cursor: pointer;
      transition: background .15s;
    }
    .auth-btn:hover { background: #1E4FB0; }
    .auth-btn:focus-visible, a:focus-visible { outline: 2px solid #2560CC; outline-offset: 2px; }
    .auth-error {
      background: rgba(239,83,87,.1); border: 1px solid rgba(239,83,87,.35);
      color: #B71C1C; font-size: 14px; padding: 10px 14px; border-radius: 12px;
      margin-bottom: 16px; line-height: 1.45;
    }
    .auth-switch { text-align: center; margin-top: 20px; font-size: 14.5px; color: #6B7280; }
    .auth-switch a { color: #2560CC; text-decoration: none; font-weight: 600; }
    .auth-switch a:hover { color: #0F1217; }
    .auth-plans { margin-top: 20px; font-size: 13px; color: #6B7280; line-height: 1.7; text-align: center; }
    .auth-plans b { color: #4A5260; }
    .auth-tag { text-align: center; font-size: 13px; color: #6B7280; margin-top: 26px; }
    .consent-box { margin: 4px 0 8px; }
    .consent-row { display: flex; gap: 10px; align-items: flex-start; font-size: 13.5px; color: #4A5260; margin: 8px 0; line-height: 1.45; }
    .consent-row input { margin-top: 3px; width: 17px; height: 17px; flex-shrink: 0; }
    .consent-row a { color: #2560CC; }
  </style>
</head>
<body>
  <div class="auth-card">
    <div class="auth-brand">${ecoaMark(64, "au")}<div class="auth-logo">${ECOA_WORDMARK}</div></div>
    <div class="auth-sub">Recebeu uma informação e ficou na dúvida? A gente checa.</div>
    <div class="auth-box">
    ${error ? `<div class="auth-error">${escapeHtml(error)}</div>` : ""}
    ${notice ? `<div class="auth-error" style="background:rgba(77,184,131,0.1); border-color:rgba(77,184,131,0.35); color:#1E7A4C;">${escapeHtml(notice)}</div>` : ""}
    <form method="post" action="${isRedefinir ? "/redefinir" : isEsqueci ? "/esqueci" : isLogin ? "/login" : "/register"}">
      ${mode === "register" ? `
      <div class="f">
        <label>Nome</label>
        <input type="text" name="name" required minlength="2" maxlength="80" value="${escapeHtml(name)}" placeholder="Seu nome ou organização">
      </div>` : ""}
      ${!isRedefinir ? `
      <div class="f">
        <label>E-mail</label>
        <input type="email" name="email" required maxlength="120" value="${escapeHtml(email)}" placeholder="voce@empresa.com.br">
      </div>` : ""}
      ${isEsqueci ? "" : isRedefinir ? `
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <div class="f">
        <label>Nova senha</label>
        <input type="password" name="password" required minlength="6" maxlength="72" placeholder="Mínimo 6 caracteres">
      </div>
      <div class="f">
        <label>Confirmar nova senha</label>
        <input type="password" name="confirm" required minlength="6" maxlength="72" placeholder="Repita a nova senha">
      </div>` : `
      <div class="f">
        <label>Senha</label>
        <input type="password" name="password" required minlength="6" maxlength="72" placeholder="${isLogin ? "Sua senha" : "Mínimo 6 caracteres"}">
      </div>`}
      ${isLogin ? `<div style="text-align:right; margin:-6px 0 14px;"><a href="/esqueci" style="font-size:13.5px; color:#2560CC;">Esqueceu a senha?</a></div>` : ""}
      ${mode === "register" ? `<div class="consent-box">${consentBoxes(false)}</div>` : ""}
      <button class="auth-btn" type="submit">${isRedefinir ? "Salvar nova senha" : isEsqueci ? "Enviar link de recuperação" : isLogin ? "Entrar" : "Criar conta grátis"}</button>
    </form>
    <div class="auth-switch">
      ${isLogin ? `Não tem conta? <a href="/register">Criar conta</a>`
        : isEsqueci || isRedefinir ? `Lembrou a senha? <a href="/login">Entrar</a>`
        : `Já tem conta? <a href="/login">Entrar</a>`}
    </div>
    </div>
    ${mode === "register" ? `
    <div class="auth-plans">
      A conta é gratuita e você pode fazer <b>quantas verificações quiser</b>, sem cartão.
    </div>` : ""}
    <div class="auth-tag">Ouvir, acolher, transformar</div>
  </div>
</body>
</html>`;
}

// ══════════════════════════════════════════════════════════
// ⚙️ PÁGINA: CONTA (configurações)
// ══════════════════════════════════════════════════════════
function renderSubPage(title, content, user) {
  const info = usageInfo(user);
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(title)} · Ecoa Saúde</title>
  <link rel="icon" href="${ECOA_FAVICON}">
  ${ECOA_FONTS}
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background:#FFFFFF; color:#1F242C; font-family:'Figtree',system-ui,sans-serif; font-size:16px; line-height:1.6; min-height:100vh; -webkit-font-smoothing:antialiased; }
    a { color:#4A5260; text-decoration:none; } a:hover { color:#0F1217; }
    header { border-bottom:1px solid #E6E8EC; padding:0 28px; display:flex; align-items:center; justify-content:space-between; height:64px; background:#F6F7F9; }
    .logo { display:flex; align-items:center; gap:10px; font-weight:800; font-size:20px; letter-spacing:-0.02em; line-height:1; }
    .logo .wm-a { color:#D8282E; } .logo .wm-b { color:#2560CC; }
    .nav { display:flex; align-items:center; gap:6px; }
    .nav a { font-size:14.5px; font-weight:600; color:#4A5260; padding:7px 12px; border-radius:999px; transition:background .15s, color .15s; }
    .nav a:hover { color:#0F1217; background:#EEF1F5; }
    .nav a.active { color:#0F1217; background:#F3F5F8; }
    .nav .sair:hover { color:#C62828; }
    .wrap { max-width:820px; margin:0 auto; padding:40px 24px 80px; }
    .page-title { font-size:30px; font-weight:800; letter-spacing:-0.015em; color:#0F1217; margin-bottom:6px; line-height:1.2; }
    .page-sub { font-size:15px; color:#4A5260; margin-bottom:32px; }
    .card { background:#F6F7F9; border:1px solid #E6E8EC; border-radius:20px; padding:26px; margin-bottom:20px; }
    .card-title { font-size:17px; font-weight:700; color:#0F1217; margin-bottom:18px; }
    .f { margin-bottom:14px; }
    .f label { display:block; font-size:13.5px; font-weight:600; color:#4A5260; margin-bottom:6px; }
    .f input { width:100%; background:#F3F5F8; border:1px solid #E3E6EB; border-radius:14px; color:#0F1217; font-family:inherit; font-size:16px; padding:11px 14px; outline:none; transition:border-color .15s, box-shadow .15s; }
    .f input:focus { border-color:#2560CC; box-shadow:0 0 0 3px rgba(37,96,204,.16); }
    .f input[disabled] { color:#6B7280; cursor:not-allowed; }
    .btn { padding:11px 24px; background:#2560CC; color:#fff; border:none; border-radius:999px; font-family:inherit; font-size:15px; font-weight:700; cursor:pointer; transition:background .15s; }
    .btn:hover { background:#1E4FB0; }
    :focus-visible { outline:2px solid #2560CC; outline-offset:2px; }
    .msg-ok { background:rgba(77,184,131,.1); border:1px solid rgba(77,184,131,.35); color:#1E7A4C; font-size:14px; padding:10px 14px; border-radius:12px; margin-bottom:20px; }
    .msg-err { background:rgba(239,83,87,.1); border:1px solid rgba(239,83,87,.35); color:#B71C1C; font-size:14px; padding:10px 14px; border-radius:12px; margin-bottom:20px; }
    .usage-bar { height:6px; background:#E6E8EC; border-radius:3px; overflow:hidden; margin-top:10px; }
    .usage-fill { height:100%; border-radius:3px; }
    .plans-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:16px; }
    .plan-card { background:#F6F7F9; border:1px solid #E6E8EC; border-radius:20px; padding:26px 22px; display:flex; flex-direction:column; transition:border-color .15s; position:relative; }
    .plan-card:hover { border-color:#D5D9E0; }
    .plan-card.current { border-color:#2560CC; }
    .plan-badge { position:absolute; top:-11px; left:50%; transform:translateX(-50%); background:#2560CC; color:#fff; font-size:12px; font-weight:700; padding:3px 12px; border-radius:999px; white-space:nowrap; }
    .plan-name { font-size:20px; font-weight:800; color:#0F1217; margin-bottom:4px; }
    .plan-price { font-size:28px; font-weight:800; color:#2560CC; margin-bottom:14px; }
    .plan-feats { list-style:none; font-size:14.5px; color:#4A5260; line-height:2; margin-bottom:20px; flex:1; }
    .plan-feats li::before { content:'✓ '; color:#2E8B57; }
    .plan-btn { width:100%; padding:11px; border-radius:999px; font-family:inherit; font-size:14.5px; font-weight:700; cursor:pointer; border:1px solid #D5D9E0; background:transparent; color:#1F242C; transition:all .15s; text-align:center; display:block; }
    .plan-btn:hover { background:#0F1217; color:#FFFFFF; border-color:#0F1217; }
    .plan-btn[disabled] { opacity:.35; cursor:default; }
    .plan-btn[disabled]:hover { background:transparent; color:#1F242C; border-color:#D5D9E0; }
    footer { border-top:1px solid #E6E8EC; padding:18px 28px; text-align:center; font-size:13px; color:#6B7280; }
    @media (max-width: 700px) {
      header { height:auto; min-height:60px; flex-wrap:wrap; padding:10px 14px; gap:8px 12px; }
      .nav { flex-wrap:wrap; gap:4px; }
      .wrap { padding:24px 14px 60px; }
      .card { padding:18px 16px; }
      table { font-size:12px !important; }
    }
  </style>
</head>
<body>
<header>
  <a class="logo" href="/">${ecoaMark(28, "sp")}${ECOA_WORDMARK}</a>
  <nav class="nav">
    <a href="/">Verificar</a>
    ${isAdmin(user) ? `<a href="/admin" class="${title==='Admin'?'active':''}" style="color:#9A7400;">Admin</a>` : ""}
    <a href="/conta" class="${title==='Minha Conta'?'active':''}">Conta</a>
    <a href="/logout" class="sair">Sair</a>
  </nav>
</header>
<div class="wrap">
${content}
</div>
<footer>Ecoa Saúde · ${escapeHtml(user.name)} · ${info.used} ${info.used === 1 ? "verificação" : "verificações"} este mês · ${info.total} no total</footer>
</body>
</html>`;
}

function renderContaPage(user, q = {}) {
  const info = usageInfo(user);
  let msg = "";
  if (q.ok === "perfil") msg = `<div class="msg-ok">✓ Perfil atualizado com sucesso.</div>`;
  if (q.ok === "senha") msg = `<div class="msg-ok">✓ Senha alterada com sucesso.</div>`;
  if (q.erro) msg = `<div class="msg-err">${escapeHtml(q.erro)}</div>`;

  const content = `
  <div class="page-title">Minha Conta</div>
  <div class="page-sub">Gerencie seu perfil, senha e acompanhe seu uso.</div>
  ${msg}

  <div class="card">
    <div class="card-title">Seu uso</div>
    <div style="display:flex; justify-content:space-between; align-items:baseline; flex-wrap:wrap; gap:10px;">
      <div>
        <span style="font-size:22px; font-weight:700; color:#14171C;">${info.used}</span>
        <span style="font-size:13.5px; color:#6B7280; margin-left:8px;">verificações este mês</span>
      </div>
      <div style="font-size:14px; color:#2560CC; font-weight:600;">${info.total} no total</div>
    </div>
    <div style="margin-top:14px; font-size:13.5px; color:#6B7280;">Você pode fazer quantas verificações quiser, sem limite.</div>
  </div>

  <div class="card">
    <div class="card-title">Perfil</div>
    <form method="post" action="/conta/perfil">
      <div class="f">
        <label>Nome</label>
        <input type="text" name="name" required minlength="2" maxlength="80" value="${escapeHtml(user.name)}">
      </div>
      <div class="f">
        <label>E-mail (não pode ser alterado)</label>
        <input type="email" value="${escapeHtml(user.email)}" disabled>
      </div>
      <button class="btn" type="submit">Salvar perfil</button>
    </form>
  </div>

  <div class="card">
    <div class="card-title">Alterar Senha</div>
    <form method="post" action="/conta/senha">
      <div class="f">
        <label>Senha atual</label>
        <input type="password" name="current" required>
      </div>
      <div class="f">
        <label>Nova senha</label>
        <input type="password" name="password" required minlength="6" maxlength="72" placeholder="Mínimo 6 caracteres">
      </div>
      <div class="f">
        <label>Confirmar nova senha</label>
        <input type="password" name="confirm" required minlength="6" maxlength="72">
      </div>
      <button class="btn" type="submit">Alterar senha</button>
    </form>
  </div>

  <div class="card">
    <div class="card-title">Privacidade</div>
    <p style="font-size:14px; color:#4A5260; margin-bottom:12px; line-height:1.5;">Uso das suas perguntas em pesquisa: <strong>${user.research_consent ? "autorizado" : "não autorizado"}</strong>.</p>
    <a class="btn" href="/consentimento" style="display:inline-block; text-decoration:none;">Mudar autorização</a>
    <a href="/privacidade" target="_blank" rel="noopener" style="margin-left:14px; font-size:14px; color:#2560CC;">Ler o Aviso de Privacidade</a>
  </div>

  <div class="card" style="border-color:rgba(229,57,53,0.35);">
    <div class="card-title" style="color:#C62828;">Zona de Perigo</div>
    <div style="font-size:13px; color:#6B7280; margin-bottom:6px;">Conta criada em ${new Date(user.created_at).toLocaleDateString("pt-BR", { day:"2-digit", month:"long", year:"numeric" })}</div>
    <p style="font-size:14px; color:#4A5260; margin-bottom:18px; line-height:1.5;">Excluir sua conta remove permanentemente seus dados de acesso e histórico de uso. <strong style="color:#C62828;">Esta ação não pode ser desfeita.</strong><br><span style="font-size:12px; color:#6B7280;">O registro de acessos e os eventos de verificação, que não guardam o texto das mensagens, deixam de ter vínculo com você.</span></p>
    <form method="post" action="/conta/excluir" onsubmit="return confirm('Tem certeza ABSOLUTA? Sua conta e todos os dados serão apagados permanentemente. Esta ação NÃO pode ser desfeita.');">
      <div class="f">
        <label>Digite sua senha para confirmar</label>
        <input type="password" name="password" required placeholder="Sua senha atual">
      </div>
      <button type="submit" style="padding:12px 26px; background:transparent; color:#C62828; border:1px solid #C62828; border-radius:2px; font-size:14px; font-weight:700; letter-spacing:0.12em; text-transform:uppercase; cursor:pointer; transition:all 0.15s;" onmouseover="this.style.background='#C62828';this.style.color='#fff'" onmouseout="this.style.background='transparent';this.style.color='#C62828'">Excluir minha conta</button>
    </form>
  </div>`;
  return renderSubPage("Minha Conta", content, user);
}

// ══════════════════════════════════════════════════════════
// 🎨 ECOA SAÚDE — marca (símbolo em SVG + favicon)
// ══════════════════════════════════════════════════════════
function ecoaMark(size = 32, idp = "mk", extraClass = "") {
  const bubbleA = `<circle cx="24" cy="24" r="18"/><path d="M11 35 L6 49 L22 41 Z"/>`;
  const bubbleB = `<circle cx="40" cy="26" r="18"/><path d="M53 37 L58 51 L42 43 Z"/>`;
  return `<svg class="ecoa-mark ${extraClass}" width="${size}" height="${Math.round(size * 56 / 64)}" viewBox="0 0 64 56" aria-hidden="true" focusable="false">
    <defs><clipPath id="${idp}-b">${bubbleB}</clipPath></defs>
    <g fill="#D8282E">${bubbleA}</g>
    <g fill="#2560CC">${bubbleB}</g>
    <g fill="#8C1D3B" clip-path="url(#${idp}-b)">${bubbleA}</g>
    <circle class="mk-dot" cx="27" cy="25" r="2.3" fill="#fff"/>
    <circle class="mk-dot" cx="32.5" cy="25" r="2.3" fill="#fff"/>
    <circle class="mk-dot" cx="38" cy="25" r="2.3" fill="#fff"/>
  </svg>`;
}
const ECOA_FAVICON = "data:image/svg+xml," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 56"><defs><clipPath id="b"><circle cx="40" cy="26" r="18"/><path d="M53 37 L58 51 L42 43 Z"/></clipPath></defs><g fill="#D8282E"><circle cx="24" cy="24" r="18"/><path d="M11 35 L6 49 L22 41 Z"/></g><g fill="#2560CC"><circle cx="40" cy="26" r="18"/><path d="M53 37 L58 51 L42 43 Z"/></g><g fill="#8C1D3B" clip-path="url(#b)"><circle cx="24" cy="24" r="18"/><path d="M11 35 L6 49 L22 41 Z"/></g><circle cx="27" cy="25" r="2.3" fill="#fff"/><circle cx="32.5" cy="25" r="2.3" fill="#fff"/><circle cx="38" cy="25" r="2.3" fill="#fff"/></svg>`
);
const ECOA_FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Figtree:wght@400;500;600;700;800&family=Barlow+Condensed:wght@400;600;700&family=Barlow:wght@300;400&display=swap" rel="stylesheet">`;
const ECOA_WORDMARK = `<span class="wm"><span class="wm-a">Ecoa</span><span class="wm-b">Saúde</span></span>`;

function renderPage(content = "", user = null) {
  const hasResult = !!content;

  // 👤 Bloco da conta (rodapé da barra lateral)
  let accountBlock = "";
  if (user) {
    const info = usageInfo(user);
    const initial = escapeHtml(String(user.name || "?").trim().charAt(0).toUpperCase() || "?");
    accountBlock = `
      <div class="account">
        <div class="account-row">
          <div class="avatar" aria-hidden="true">${initial}</div>
          <div class="account-id">
            <div class="account-name">${escapeHtml(user.name)}</div>
            <div class="account-plan">${isAdmin(user) ? "Admin" : "Verificações ilimitadas"}</div>
          </div>
          <a class="icon-btn" href="/logout" title="Sair" aria-label="Sair">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l-5-5 5-5"/><path d="M5 12h11"/></svg>
          </a>
        </div>
        <div class="usage">
          <div class="usage-text"><span style="color:var(--accent-blue);">${info.used} ${info.used === 1 ? "verificação" : "verificações"}</span> este mês</div>
        </div>
        <nav class="account-links">
          ${isAdmin(user) ? `<a href="/admin" class="is-admin">Admin</a>` : ""}
          <a href="/conta">Conta</a>
        </nav>
      </div>`;
  }

  // 📜 Histórico
  const historyHtml = (() => {
    const empty = `<div class="sidebar-empty">Suas verificações aparecem aqui.</div>`;
    if (!user) return empty;
    const items = getHistory(user.id);
    if (!items.length) return empty;
    const V_COLORS = { provavelmente_falso: "var(--c-red)", suspeito: "var(--c-amber)", nao_verificado: "var(--c-blue)", provavelmente_verdadeiro: "var(--c-green)" };
    return `<div class="sidebar-items">` + items.map(h => {
      const label = h.text.length > 60 ? h.text.slice(0, 60) + "…" : h.text;
      const dot = h.verdict && V_COLORS[h.verdict]
        ? `<span class="h-dot" style="background:${V_COLORS[h.verdict]};"></span>` : `<span class="h-dot h-dot-empty"></span>`;
      const btn = h.verdict
        ? `<button class="sidebar-item-btn" title="${escapeHtml(h.text)}" onclick="location.href='/historico/ver/${h.id}'">${dot}<span class="h-label">${escapeHtml(label)}</span></button>`
        : `<button class="sidebar-item-btn" title="${escapeHtml(h.text)}" data-text="${escapeHtml(h.text)}" onclick="historyUse(this)">${dot}<span class="h-label">${escapeHtml(label)}</span></button>`;
      return `<div class="sidebar-item" data-hid="${h.id}">
        ${btn}
        <button class="sidebar-item-del" title="Remover" aria-label="Remover do histórico" onclick="historyDel(${h.id}, this)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>`;
    }).join("") + `</div>`;
  })();

  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="theme-color" content="#FFFFFF">
  <title>Ecoa Saúde</title>
  <link rel="icon" href="${ECOA_FAVICON}">
  ${ECOA_FONTS}
  <style>
    :root {
      /* superfícies */
      --side:  #F6F7F9;
      --bg:    #FFFFFF;
      --bg2:   #F6F7F9;
      --bg3:   #EEF1F5;
      --dock:  #F3F5F8;
      --line:  #E6E8EC;
      --line2: #D5D9E0;
      /* texto */
      --muted: #6B7280;
      --dim:   #4A5260;
      --text:  #1F242C;
      --white: #0F1217;
      /* marca (logo) */
      --brand-red:  #D8282E;
      --brand-blue: #2560CC;
      --brand-blue-hover: #1E4FB0;
      --red:   #C62828;
      /* semântica do relatório */
      --c-red:   #C62828;
      --c-amber: #B45F06;
      --c-blue:  #2560CC;
      --c-green: #2E8B57;
      --accent-blue: #2560CC;

      --font: 'Figtree', system-ui, -apple-system, 'Segoe UI', sans-serif;
      --side-w: 272px;
    }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: var(--font);
      font-size: 16px;
      line-height: 1.6;
      -webkit-font-smoothing: antialiased;
      overflow: hidden;
    }
    a { color: var(--dim); text-decoration: none; }
    a:hover { color: var(--white); }
    button { font-family: inherit; }
    :focus-visible { outline: 2px solid var(--accent-blue); outline-offset: 2px; border-radius: 8px; }
    [hidden] { display: none !important; }

    /* ── Wordmark ───────────────────────────── */
    .wm { font-weight: 800; letter-spacing: -0.02em; line-height: 1; }
    .wm-a { color: var(--brand-red); }
    .wm-b { color: #2560CC; }
    .ecoa-mark { display: block; flex-shrink: 0; overflow: visible; }

    /* ── Estrutura ──────────────────────────── */
    .app { display: flex; height: 100vh; height: 100dvh; }

    .sidebar {
      width: var(--side-w);
      flex-shrink: 0;
      background: var(--side);
      border-right: 1px solid var(--line);
      display: flex;
      flex-direction: column;
      min-height: 0;
    }
    .side-top { padding: 16px 14px 10px; }
    .brand { display: flex; align-items: center; gap: 10px; padding: 4px 6px 16px; color: inherit; }
    .brand .wm { font-size: 20px; }
    .brand:hover { color: inherit; }
    .icon-btn.side-close { display: none; margin-left: auto; }

    .new-btn {
      display: flex; align-items: center; gap: 10px;
      width: 100%;
      padding: 10px 12px;
      border: 1px solid var(--line2);
      border-radius: 12px;
      color: var(--white);
      font-size: 14.5px; font-weight: 600;
      transition: background .15s, border-color .15s;
    }
    .new-btn:hover { background: var(--bg2); border-color: var(--muted); color: var(--white); }
    .new-btn svg { color: var(--dim); }

    .side-history { flex: 1; min-height: 0; overflow-y: auto; padding: 6px 8px 12px; scrollbar-width: thin; scrollbar-color: var(--line2) transparent; }
    .sidebar-label {
      display: flex; align-items: center; justify-content: space-between;
      padding: 12px 8px 6px;
      font-size: 12.5px; font-weight: 600; color: var(--muted);
    }
    .sidebar-clear { background: none; border: none; color: var(--muted); font-size: 12.5px; cursor: pointer; padding: 2px 4px; }
    .sidebar-clear:hover { color: var(--c-red); }
    .sidebar-empty { font-size: 13.5px; color: var(--muted); padding: 6px 8px; }
    .sidebar-items { display: flex; flex-direction: column; gap: 1px; }
    .sidebar-item { display: flex; align-items: center; border-radius: 10px; transition: background .12s; }
    .sidebar-item:hover { background: var(--bg2); }
    .sidebar-item-btn {
      flex: 1; min-width: 0;
      display: flex; align-items: center; gap: 10px;
      background: none; border: none; cursor: pointer; text-align: left;
      padding: 8px 4px 8px 10px;
      font-size: 14px; color: var(--dim); line-height: 1.35;
    }
    .sidebar-item-btn:hover { color: var(--white); }
    .h-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .h-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
    .h-dot-empty { border: 1px solid var(--line2); }
    .sidebar-item-del {
      display: grid; place-items: center;
      width: 28px; height: 28px; margin-right: 4px;
      background: none; border: none; border-radius: 8px;
      color: transparent; cursor: pointer; flex-shrink: 0;
    }
    .sidebar-item:hover .sidebar-item-del, .sidebar-item-del:focus-visible { color: var(--muted); }
    .sidebar-item-del:hover { color: var(--c-red) !important; background: var(--bg3); }

    .account { border-top: 1px solid var(--line); padding: 12px 14px 14px; }
    .account-row { display: flex; align-items: center; gap: 10px; }
    .avatar {
      width: 34px; height: 34px; border-radius: 50%;
      display: grid; place-items: center;
      background: var(--brand-blue); color: #fff;
      font-weight: 700; font-size: 15px; flex-shrink: 0;
    }
    .account-id { flex: 1; min-width: 0; }
    .account-name { font-size: 14px; font-weight: 600; color: var(--white); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.3; }
    .account-plan { font-size: 12.5px; color: var(--muted); line-height: 1.3; }
    .icon-btn {
      display: grid; place-items: center;
      width: 34px; height: 34px; border-radius: 50%;
      color: var(--muted); background: none; border: none; cursor: pointer; flex-shrink: 0;
      transition: background .15s, color .15s;
    }
    .icon-btn:hover { background: var(--bg3); color: var(--white); }
    a.icon-btn[href="/logout"]:hover { color: var(--c-red); }
    .usage { margin-top: 10px; }
    .usage-text { font-size: 12.5px; color: var(--muted); }
    .usage-bar { height: 3px; background: var(--line); border-radius: 3px; overflow: hidden; margin-top: 6px; }
    .usage-fill { height: 100%; border-radius: 3px; }
    .account-links { display: flex; gap: 16px; margin-top: 10px; font-size: 13.5px; font-weight: 500; }
    .account-links a { color: var(--dim); }
    .account-links a:hover { color: var(--white); }
    .account-links .is-admin { color: #9A7400; }

    /* ── Palco (área do chat) ───────────────── */
    .stage { flex: 1; min-width: 0; display: flex; flex-direction: column; position: relative; }
    .topbar { display: none; }

    .thread { overflow-y: auto; scrollbar-width: thin; scrollbar-color: var(--line2) transparent; }
    .thread-inner { width: 100%; max-width: 820px; margin: 0 auto; padding: 0 24px; }

    body.is-home .stage { overflow-y: auto; }
    body.is-home .thread { flex: none; overflow: visible; margin-top: auto; padding-top: 24px; }
    body.is-home .dock { margin-bottom: auto; padding-bottom: 32px; }
    body.is-chat .thread { flex: 1; min-height: 0; }
    body.is-chat .hero, body.is-chat .suggestions { display: none; }
    body.is-home .msg-result { display: none; }

    /* Boas-vindas */
    .hero { text-align: center; padding: 0 0 28px; }
    .hero-mark { position: relative; width: 84px; height: 74px; margin: 0 auto 22px; }
    .hero-mark .ecoa-mark { position: relative; z-index: 1; }
    .echo {
      position: absolute; left: 50%; top: 48%;
      width: 84px; height: 84px; margin: -42px 0 0 -42px;
      border-radius: 50%;
      border: 1.5px solid var(--brand-red);
      opacity: 0;
      animation: echo 1.8s cubic-bezier(.2,.6,.3,1) .15s 1 both;
    }
    .echo.e2 { border-color: #2560CC; animation-delay: .55s; }
    @keyframes echo {
      0%   { transform: scale(.7); opacity: .55; }
      100% { transform: scale(2.1); opacity: 0; }
    }
    .hero h1 { font-size: clamp(26px, 3.4vw, 34px); font-weight: 700; color: var(--white); letter-spacing: -0.015em; line-height: 1.2; }
    .hero p { margin: 10px auto 0; max-width: 46ch; font-size: 16px; color: var(--dim); }

    /* Mensagens */
    .msg-result, .pending { padding: 32px 0 24px; }
    .msg-user {
      margin: 0 0 22px auto;
      max-width: min(78%, 560px);
      width: fit-content;
      background: var(--dock);
      color: var(--white);
      padding: 11px 16px;
      border-radius: 20px 20px 6px 20px;
      font-size: 15.5px;
      overflow-wrap: anywhere;
    }
    .msg-user-file { display: flex; align-items: center; gap: 8px; font-size: 13.5px; color: var(--dim); }
    .msg-user-file + .msg-user-text:not(:empty) { margin-top: 6px; }
    .msg-bot { display: grid; grid-template-columns: 34px 1fr; gap: 14px; align-items: start; }
    .bot-avatar {
      width: 34px; height: 34px; border-radius: 50%;
      background: #fff;
      box-shadow: inset 0 0 0 1px var(--line);
      display: grid; place-items: center;
    }
    .bot-name { font-size: 14px; font-weight: 700; color: var(--white); line-height: 34px; }
    .bot-body { min-width: 0; }

    /* Pensando (usa as bolinhas do símbolo) */
    .thinking .mk-dot { transform-box: fill-box; transform-origin: center; animation: think 1.1s ease-in-out infinite; }
    .thinking .mk-dot:nth-of-type(2) { animation-delay: .15s; }
    .thinking .mk-dot:nth-of-type(3) { animation-delay: .3s; }
    @keyframes think {
      0%, 60%, 100% { transform: translateY(0); opacity: .55; }
      30% { transform: translateY(-2.5px); opacity: 1; }
    }
    .think-title { font-size: 15.5px; color: var(--white); margin: 2px 0 12px; }
    .l-steps { display: flex; flex-direction: column; gap: 2px; }
    .l-step { display: flex; align-items: center; gap: 10px; font-size: 14.5px; color: var(--muted); padding: 3px 0; transition: color .3s; }
    .l-dot { width: 8px; height: 8px; border-radius: 50%; border: 1.5px solid var(--line2); flex-shrink: 0; transition: all .3s; }
    .l-step.active { color: var(--white); }
    .l-step.active .l-dot { border-color: var(--accent-blue); background: var(--accent-blue); box-shadow: 0 0 0 4px rgba(37,96,204,.16); }
    .l-step.done { color: var(--dim); }
    .l-step.done .l-dot { border-color: var(--c-green); background: var(--c-green); }

    /* ── Composer (barra de chat) ───────────── */
    .dock { width: 100%; max-width: 820px; margin: 0 auto; padding: 0 24px 14px; }
    body.is-chat .dock { padding-top: 6px; }
    .composer {
      background: var(--dock);
      border: 1px solid #E3E6EB;
      border-radius: 28px;
      padding: 7px;
      box-shadow: 0 1px 2px rgba(16,24,40,.04), 0 6px 20px rgba(16,24,40,.06);
      transition: border-color .15s, box-shadow .15s;
    }
    .composer:focus-within { border-color: #B9C0CB; background: #fff; }
    .composer.is-drag { border-color: var(--accent-blue); box-shadow: 0 0 0 3px rgba(37,96,204,.18); }
    .composer.is-busy { opacity: .7; }

    .attach {
      display: flex; align-items: center; gap: 10px;
      margin: 3px 3px 6px; padding: 8px 10px 8px 8px;
      width: fit-content; max-width: calc(100% - 6px);
      background: var(--bg3); border: 1px solid var(--line2); border-radius: 14px;
    }
    .attach-ico { width: 34px; height: 34px; border-radius: 9px; background: var(--brand-blue); color: #fff; display: grid; place-items: center; flex-shrink: 0; }
    .attach-txt { min-width: 0; line-height: 1.25; }
    .attach-name { font-size: 13.5px; color: var(--white); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 38ch; }
    .attach-meta { font-size: 12px; color: var(--muted); }
    .attach .icon-btn { width: 26px; height: 26px; }

    .composer-row { display: flex; align-items: flex-end; gap: 4px; }
    .c-btn {
      width: 42px; height: 42px; border-radius: 50%;
      display: grid; place-items: center;
      background: none; border: none; color: var(--white);
      cursor: pointer; flex-shrink: 0;
      transition: background .15s, color .15s;
    }
    .c-btn:hover { background: #E3E6EB; }
    .c-btn.is-live { color: var(--c-red); background: rgba(239,83,87,.14); }
    .c-btn input[type=file] { display: none; }

    .composer textarea {
      flex: 1; min-width: 0;
      background: none; border: none; outline: none; resize: none;
      color: var(--white);
      font-family: var(--font); font-size: 16.5px; line-height: 1.5;
      padding: 9px 6px;
      height: 42px; max-height: 168px;
    }
    .composer textarea::placeholder { color: #7A818C; }

    .counter { align-self: center; font-size: 12.5px; color: var(--muted); padding: 0 6px; font-variant-numeric: tabular-nums; }
    .counter.is-max { color: var(--c-red); }

    .send {
      width: 42px; height: 42px; border-radius: 50%;
      display: grid; place-items: center;
      background: var(--brand-blue); color: #fff;
      border: none; cursor: pointer; flex-shrink: 0;
      transition: background .15s, transform .1s;
    }
    .send:hover:not(:disabled) { background: var(--brand-blue-hover); }
    .send:active:not(:disabled) { transform: scale(.94); }
    .send:disabled { background: #E3E6EB; color: #9AA1AC; cursor: default; }

    .suggestions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-top: 16px; }
    .sugg {
      background: none; border: 1px solid var(--line2); border-radius: 999px;
      color: var(--dim); font-size: 14px; padding: 7px 14px; cursor: pointer;
      transition: border-color .15s, color .15s, background .15s;
    }
    .sugg:hover { border-color: var(--muted); color: var(--white); background: var(--bg2); }

    .dock-note { text-align: center; font-size: 12.5px; color: var(--muted); margin-top: 10px; }
    .dock-note.is-error { color: var(--c-red); }

    /* ══ Relatório (classes geradas pelo servidor) ══ */
    .result-body { min-width: 0; }
    .no-result { color: var(--text); font-size: 15.5px; padding-top: 6px; }
    .result-wrap { display: flex; flex-direction: column; gap: 26px; padding-top: 6px; }

    .r-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .r-tag {
      font-size: 12px; font-weight: 700; letter-spacing: .02em;
      background: var(--bg3); color: var(--white);
      border: 1px solid var(--line2);
      padding: 2px 10px; border-radius: 999px;
    }
    .r-ts { font-size: 13px; color: var(--muted); }
    .r-query { font-size: 13.5px; color: var(--dim); font-style: italic; }

    .verdict-block {
      display: flex; justify-content: space-between; align-items: flex-start; gap: 20px;
      padding: 20px 22px;
      border: 1px solid var(--line);
      border-radius: 18px;
      background: var(--bg2);
      position: relative; overflow: hidden;
    }
    .verdict-block::before { content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 4px; }
    .verdict-block.vf { background: #FDF1F1; border-color: #F3CFCF; }
    .verdict-block.vs { background: #FDF5EA; border-color: #F1DDBE; }
    .verdict-block.vn { background: #EEF3FC; border-color: #CCDAF3; }
    .verdict-block.vt { background: #EDF7F1; border-color: #C8E6D4; }
    .verdict-block.vf::before { background: var(--c-red); }
    .verdict-block.vs::before { background: var(--c-amber); }
    .verdict-block.vn::before { background: var(--c-blue); }
    .verdict-block.vt::before { background: var(--c-green); }
    .verdict-label { font-size: 22px; font-weight: 800; letter-spacing: -0.01em; line-height: 1.2; margin-bottom: 6px; }
    .vf .verdict-label, .vf .conf-num { color: var(--c-red); }
    .vs .verdict-label, .vs .conf-num { color: var(--c-amber); }
    .vn .verdict-label, .vn .conf-num { color: var(--c-blue); }
    .vt .verdict-label, .vt .conf-num { color: var(--c-green); }
    .verdict-summary { font-size: 15.5px; color: var(--text); line-height: 1.55; max-width: 560px; }
    .verdict-right { text-align: right; flex-shrink: 0; min-width: 92px; }
    .conf-num { font-size: 38px; font-weight: 800; line-height: 1; font-variant-numeric: tabular-nums; }
    .ev-level { font-size: 15px; font-weight: 800; line-height: 1.25; margin-bottom: 6px; max-width: 230px; margin-left: auto; }
    .vf .ev-level { color: var(--c-red); } .vs .ev-level { color: var(--c-amber); } .vn .ev-level { color: var(--c-blue); } .vt .ev-level { color: var(--c-green); }
    .ev-counts { font-size: 13px; color: var(--muted); line-height: 1.5; }
    .claim-block { padding: 14px 16px; border: 1px solid var(--line); border-radius: 14px; background: var(--bg2); }
    .claim-text { font-size: 16.5px; font-weight: 600; color: var(--text); line-height: 1.45; }
    .claim-hint { font-size: 13px; color: var(--muted); margin-top: 6px; }
    .rel-tag { display: inline-block; align-self: flex-start; font-size: 12px; font-weight: 700; padding: 2px 9px; border-radius: 999px; }
    .rel-same { background: #EDF7F1; color: #1E7A4C; border: 1px solid #C8E6D4; }
    .rel-rel { background: #EEF3FC; color: #2560CC; border: 1px solid #CCDAF3; }
    .src-date { font-size: 12.5px; color: var(--muted); }
    .src-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .src-chip { font-size: 12.5px; text-decoration: none; color: #2560CC; background: #EEF3FC; border: 1px solid #CCDAF3; border-radius: 999px; padding: 2px 10px; }
    .src-chip:hover { background: #E0EAFB; }
    .hidden-note { font-size: 13px; color: var(--muted); margin-top: 8px; font-style: italic; }
    .down-note { font-size: 14px; color: #8A5A00; background: #FDF5EA; border: 1px solid #F1DDBE; border-radius: 12px; padding: 10px 14px; line-height: 1.5; }
    .media-block { padding: 16px; border: 1px solid var(--line); border-radius: 18px; background: var(--bg2); display: flex; flex-direction: column; gap: 10px; }
    .texture-map { width: 100%; max-width: 480px; border-radius: 8px; border: 1px solid var(--line); }
    .media-cap { font-size: 13.5px; color: var(--muted); line-height: 1.5; }
    .media-note { font-size: 14.5px; color: var(--text); line-height: 1.55; }
    .clarify-block { padding: 18px; border: 1px solid #CCDAF3; border-radius: 18px; background: #EEF3FC; display: flex; flex-direction: column; gap: 10px; }
    .clarify-q { font-size: 17px; font-weight: 600; color: var(--text); }
    .clarify-orig { font-size: 13px; color: var(--muted, #64748b); margin: 0 0 6px; }
    .clarify-claim { font-size: 15.5px; color: var(--text); }
    .clarify-btn { padding: 11px 22px; background: #2560CC; color: #fff; border: none; border-radius: 999px; font-family: inherit; font-size: 15px; font-weight: 700; cursor: pointer; }
    .clarify-hint { font-size: 13.5px; color: var(--muted); }
    .conf-unit { font-size: 19px; }
    .conf-desc { font-size: 12px; color: var(--muted); margin: 4px 0 8px; }
    .conf-bar { height: 4px; background: var(--line); border-radius: 4px; overflow: hidden; }
    .conf-fill { height: 100%; border-radius: 4px; }
    .vf .conf-fill { background: var(--c-red); }
    .vs .conf-fill { background: var(--c-amber); }
    .vn .conf-fill { background: var(--c-blue); }
    .vt .conf-fill { background: var(--c-green); }

    .block-label { font-size: 15px; font-weight: 700; color: var(--white); margin-bottom: 12px; }
    .reply-block { padding: 18px 20px; border-radius: 18px; background: var(--bg2); border: 1px solid var(--line); }
    .reply-text { font-size: 16.5px; color: var(--text); line-height: 1.7; }

    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 22px; }
    .reasons-list { display: flex; flex-direction: column; gap: 12px; }
    .reason-row { display: flex; gap: 12px; align-items: flex-start; }
    .reason-i { font-size: 13px; font-weight: 700; color: var(--accent-blue); min-width: 22px; padding-top: 3px; font-variant-numeric: tabular-nums; }
    .reason-t { font-size: 15.5px; color: var(--text); line-height: 1.55; }

    .src-list { display: flex; flex-direction: column; gap: 8px; }
    .src-item { padding: 13px 15px; border: 1px solid var(--line); border-radius: 14px; background: var(--bg2); display: flex; flex-direction: column; gap: 6px; transition: border-color .15s; }
    .src-item:hover { border-color: var(--line2); }
    .src-row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .result-wrap .reason-i { min-width: 22px; flex-shrink: 0; white-space: nowrap; }
    .result-wrap .src-row { flex-wrap: wrap; }
    .result-wrap .src-pub { flex-shrink: 0; }
    .src-pub { font-size: 13.5px; font-weight: 700; color: var(--white); }
    .src-rating { font-size: 12.5px; color: var(--muted); text-align: right; }
    .src-text { font-size: 14px; color: var(--dim); line-height: 1.5; }
    .src-link { font-size: 12px; color: var(--muted); word-break: break-all; }
    .src-link:hover { color: var(--accent-blue); }

    .steps-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; }
    .step { display: flex; gap: 12px; align-items: flex-start; }
    .step-num { font-size: 22px; font-weight: 800; color: var(--line2); line-height: 1; min-width: 30px; }
    .step-title { font-size: 15px; font-weight: 700; color: var(--white); margin-bottom: 3px; }
    .step-desc { font-size: 13.5px; color: var(--muted); line-height: 1.5; }
    .examples-label { font-size: 13px; font-weight: 600; color: var(--muted); margin: 14px 0 8px; }
    .example-chips { display: flex; flex-wrap: wrap; gap: 8px; }
    .chip { background: none; border: 1px solid var(--line2); color: var(--dim); font-size: 13px; padding: 6px 12px; border-radius: 999px; cursor: pointer; }
    .chip:hover { border-color: var(--accent-blue); color: var(--white); }
    .sources-strip { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px 22px; padding: 14px 18px; background: var(--bg2); border: 1px solid var(--line); border-radius: 14px; font-size: 13px; }
    .sources-title { font-size: 13px; font-weight: 700; color: var(--muted); }
    .source-item { color: var(--dim); white-space: nowrap; }
    .source-sub { color: var(--muted); font-size: 12px; }

    .carousel-outer { position: relative; }
    .carousel-viewport { overflow: hidden; width: 100%; }
    .carousel-track { display: flex; gap: 12px; transition: transform .35s cubic-bezier(.25,.46,.45,.94); will-change: transform; }
    .news-slide {
      flex: 0 0 calc((100% - 24px) / 3);
      padding: 15px 16px; border: 1px solid var(--line); border-radius: 14px;
      display: flex; flex-direction: column; gap: 10px;
      background: var(--bg2); transition: border-color .15s;
    }
    .news-slide:hover { border-color: var(--line2); }
    .news-header { display: flex; align-items: center; gap: 10px; }
    .news-favicon-wrap { width: 26px; height: 26px; flex-shrink: 0; }
    .news-favicon { width: 26px; height: 26px; border-radius: 6px; object-fit: contain; background: var(--bg3); display: block; }
    .news-favicon-fallback { width: 26px; height: 26px; border-radius: 6px; background: var(--line2); color: var(--dim); font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; }
    .news-header .src-pub { flex: 1; }
    .news-header .src-rating { flex-shrink: 0; }
    .news-title { font-size: 15px; color: var(--white); line-height: 1.45; font-weight: 500; }
    .news-readlink { display: inline-flex; align-items: center; gap: 5px; margin-top: auto; font-size: 13.5px; font-weight: 600; color: var(--accent-blue); }
    .news-readlink:hover { color: var(--white); }
    .carousel-nav { display: flex; align-items: center; justify-content: space-between; margin-top: 12px; }
    .carousel-arrows { display: flex; gap: 6px; }
    .carousel-btn { width: 34px; height: 34px; border-radius: 50%; background: var(--bg3); border: 1px solid var(--line2); color: var(--dim); font-size: 15px; cursor: pointer; display: grid; place-items: center; padding: 0; line-height: 1; }
    .carousel-btn:hover { color: var(--white); background: var(--line2); }
    .carousel-btn:disabled { opacity: .3; cursor: default; }
    .carousel-dots { display: flex; gap: 6px; align-items: center; }
    .c-dot { width: 6px; height: 6px; border-radius: 50%; border: 1px solid var(--muted); background: transparent; cursor: pointer; padding: 0; transition: all .15s; }
    .c-dot.active { background: var(--accent-blue); border-color: var(--accent-blue); transform: scale(1.35); }

    .empty-msg { font-size: 15px; color: var(--muted); padding: 10px 0; font-style: italic; }
    .transcript { font-size: 15px; color: var(--dim); line-height: 1.7; white-space: pre-wrap; padding: 16px; border: 1px solid var(--line); border-radius: 14px; background: var(--bg2); }
    .disclaimer { font-size: 13px; color: var(--muted); padding-top: 16px; border-top: 1px solid var(--line); }
    .char-warning { color: var(--c-red); }

    @keyframes pulse-dot { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
    .tech-info {
      display: inline-flex; align-items: center; justify-content: center;
      width: 16px; height: 16px; min-width: 16px; border-radius: 50%;
      background: #9AA1AC; color: #fff; font-size: 10px; font-weight: 700;
      cursor: help; position: relative; line-height: 1; outline: none;
    }
    .tech-info:hover, .tech-info:focus { background: var(--brand-blue); color: #fff; }
    .tech-info::after {
      content: attr(data-tip);
      position: absolute; bottom: calc(100% + 8px); left: 50%; transform: translateX(-50%);
      background: #F6F7F9; color: #1F242C; border: 1px solid var(--line2); border-radius: 10px;
      padding: 10px 12px; width: 230px; max-width: min(230px, 78vw);
      font-size: 12.5px; font-weight: 400; font-family: var(--font); line-height: 1.5; text-align: left; white-space: normal;
      opacity: 0; visibility: hidden; transition: opacity .15s, visibility .15s;
      z-index: 100; box-shadow: 0 8px 24px rgba(16,24,40,.14); pointer-events: none;
    }
    .tech-info:hover::after, .tech-info:focus::after { opacity: 1; visibility: visible; }

    /* Nada dentro do relatório pode estourar a largura */
    .result-body, .result-wrap { max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }
    .result-body *, .result-wrap * { min-width: 0; max-width: 100%; }
    .result-body img { max-width: 100% !important; height: auto; }
    .src-link, .news-readlink, .news-title, .transcript { word-break: break-word; overflow-wrap: anywhere; }

    .backdrop { display: none; }

    /* ── Responsivo ─────────────────────────── */
    @media (max-width: 900px) {
      .sidebar {
        position: fixed; inset: 0 auto 0 0; z-index: 50;
        width: min(300px, 86vw);
        transform: translateX(-100%);
        transition: transform .22s ease;
      }
      body.side-open .sidebar { transform: none; }
      .backdrop { display: block; position: fixed; inset: 0; z-index: 40; background: rgba(15,18,23,.35); opacity: 0; pointer-events: none; transition: opacity .22s; }
      body.side-open .backdrop { opacity: 1; pointer-events: auto; }
      .icon-btn.side-close { display: grid; }

      .topbar {
        display: flex; align-items: center; gap: 6px;
        padding: 8px 10px; flex-shrink: 0;
      }
      .topbar .brand { padding: 0; gap: 8px; }
      .topbar .brand .wm { font-size: 17px; }
      .topbar .spacer { flex: 1; }
      body.is-home .topbar { position: sticky; top: 0; background: var(--bg); z-index: 5; }

      .news-slide { flex: 0 0 calc((100% - 12px) / 2); }
    }
    @media (max-width: 680px) {
      .thread-inner { padding: 0 16px; }
      .dock { padding: 0 10px 10px; padding-bottom: max(10px, env(safe-area-inset-bottom)); }
      .msg-bot { grid-template-columns: 1fr; gap: 8px; }
      .bot-head { display: flex; align-items: center; gap: 10px; }
      .bot-avatar { width: 28px; height: 28px; }
      .bot-name { line-height: 28px; }
      .two-col { grid-template-columns: 1fr; }
      .verdict-block { flex-direction: column; gap: 14px; padding: 16px; }
      .verdict-right { text-align: left; width: 100%; }
      .conf-num { font-size: 32px; }
      .result-body [style*="grid-template-columns"] { grid-template-columns: 1fr !important; }
      .result-body [style*="repeat(auto-fill"], .result-body [style*="repeat(auto-fit"] { grid-template-columns: repeat(auto-fill, minmax(118px, 1fr)) !important; }
      .source-item { white-space: normal; }
      .src-row { flex-wrap: wrap; }
      .src-rating { text-align: left; }
      .news-slide { flex: 0 0 100%; }
      .suggestions { justify-content: flex-start; flex-wrap: nowrap; overflow-x: auto; padding: 0 4px 4px; scrollbar-width: none; }
      .sugg { white-space: nowrap; }
      .attach-name { max-width: 22ch; }
      .hero p { font-size: 15px; padding: 0 8px; }
    }
    @media (min-width: 681px) {
      .bot-head { display: contents; }
      .bot-head .bot-name { display: none; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
      .echo { display: none; }
    }
  </style>
</head>
<body class="${hasResult ? "is-chat" : "is-home"}">
<div class="app">

  <!-- BARRA LATERAL -->
  <aside class="sidebar" id="sidebar" aria-label="Histórico e conta">
    <div class="side-top">
      <div style="display:flex; align-items:center;">
        <a class="brand" href="/" aria-label="Ecoa Saúde, início">${ecoaMark(30, "sb")}${ECOA_WORDMARK}</a>
        <button class="icon-btn side-close" type="button" onclick="toggleSide(false)" aria-label="Fechar menu">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>
      <a class="new-btn" href="/">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
        Nova verificação
      </a>
    </div>
    <div class="side-history">
      <div class="sidebar-label">
        <span>Recentes</span>
        <button class="sidebar-clear" type="button" onclick="historyClearAll()">Limpar</button>
      </div>
      <div id="sidebar-body">${historyHtml}</div>
    </div>
    ${accountBlock}
  </aside>
  <div class="backdrop" onclick="toggleSide(false)"></div>

  <!-- PALCO -->
  <main class="stage">
    <div class="topbar">
      <button class="icon-btn" type="button" onclick="toggleSide(true)" aria-label="Abrir menu">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h10"/></svg>
      </button>
      <a class="brand" href="/">${ecoaMark(24, "tb")}${ECOA_WORDMARK}</a>
      <span class="spacer"></span>
      <a class="icon-btn" href="/" aria-label="Nova verificação">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
      </a>
    </div>

    <div class="thread" id="thread">
      <div class="thread-inner">

        <section class="hero">
          <div class="hero-mark">
            <span class="echo"></span><span class="echo e2"></span>
            ${ecoaMark(84, "hero")}
          </div>
          <h1>O que você quer verificar hoje?</h1>
          <p>Mande uma frase, um link, uma foto ou um vídeo que recebeu. A gente checa nas fontes e te explica.</p>
        </section>

        <article class="msg-result msg-bot" aria-live="polite">
          <div class="bot-head">
            <div class="bot-avatar">${ecoaMark(24, "rs")}</div>
            <div class="bot-name">Ecoa Saúde</div>
          </div>
          <div class="bot-body">
            <div class="result-body">${content}</div>
          </div>
        </article>

        <section class="pending" id="pending" hidden>
          <div class="msg-user">
            <div class="msg-user-file" id="pending-file" hidden>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
              <span id="pending-file-name"></span>
            </div>
            <div class="msg-user-text" id="pending-text"></div>
          </div>
          <div class="msg-bot" role="status" aria-live="polite">
            <div class="bot-head">
              <div class="bot-avatar">${ecoaMark(24, "pd", "thinking")}</div>
              <div class="bot-name">Ecoa Saúde</div>
            </div>
            <div class="bot-body">
              <div class="think-title">Checando isso para você…</div>
              <div class="l-steps">
                <div class="l-step" id="ls1"><span class="l-dot"></span>Entendendo a afirmação</div>
                <div class="l-step" id="ls2"><span class="l-dot"></span>Consultando checagens de fatos</div>
                <div class="l-step" id="ls3"><span class="l-dot"></span>Buscando notícias recentes</div>
                <div class="l-step" id="ls4"><span class="l-dot"></span>Avaliando a relevância das fontes</div>
                <div class="l-step" id="ls5"><span class="l-dot"></span>Escrevendo a resposta</div>
              </div>
            </div>
          </div>
        </section>

      </div>
    </div>

    <!-- COMPOSER -->
    <div class="dock">
      <form class="composer" id="composer" method="post" action="/analyze-text" enctype="application/x-www-form-urlencoded">
        <div class="attach" id="attach" hidden>
          <div class="attach-ico" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
          </div>
          <div class="attach-txt">
            <div class="attach-name" id="attach-name"></div>
            <div class="attach-meta" id="attach-meta"></div>
          </div>
          <button class="icon-btn" type="button" id="attach-remove" aria-label="Remover arquivo">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </div>

        <div class="composer-row">
          <label class="c-btn" title="Anexar imagem ou vídeo" aria-label="Anexar imagem ou vídeo">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
            <input type="file" id="file" name="file" accept="image/*,video/*">
          </label>

          <textarea id="content" name="content" rows="1" maxlength="100" placeholder="Pergunte qualquer coisa" aria-label="Mensagem para verificar" autocomplete="off"></textarea>

          <span class="counter" id="counter" hidden>0/100</span>

          <button class="c-btn" type="button" id="mic" title="Falar" aria-label="Ditar por voz" aria-pressed="false">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>
          </button>

          <button class="send" type="submit" id="send" aria-label="Enviar" disabled>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M6 11l6-6 6 6"/></svg>
          </button>
        </div>
      </form>

      <div class="suggestions">
        <button class="sugg" type="button" data-ex="Chá de boldo cura dengue?" onclick="fillExample(this)">Chá de boldo cura dengue?</button>
        <button class="sugg" type="button" data-ex="A vacina da gripe pode causar gripe?" onclick="fillExample(this)">A vacina da gripe causa gripe?</button>
        <button class="sugg" type="button" data-ex="Água com limão em jejum emagrece?" onclick="fillExample(this)">Água com limão em jejum emagrece?</button>
      </div>

      <div class="dock-note" id="dock-note">A Ecoa Saúde pode errar. Confira as fontes antes de compartilhar.</div>
    </div>
  </main>
</div>

<script>
(function(){
  var MAX = 100, MAX_BYTES = 80 * 1024 * 1024;
  var body = document.body;
  var form = document.getElementById('composer');
  var ta = document.getElementById('content');
  var fileInput = document.getElementById('file');
  var attach = document.getElementById('attach');
  var sendBtn = document.getElementById('send');
  var counter = document.getElementById('counter');
  var note = document.getElementById('dock-note');
  var NOTE_DEFAULT = note.textContent;
  var PH_TEXT = 'Pergunte qualquer coisa';
  var PH_FILE = 'Onde você recebeu? O que dizem que mostra?';

  function hasFile(){ return !!(fileInput.files && fileInput.files.length); }
  function setNote(msg){ note.textContent = msg || NOTE_DEFAULT; note.classList.toggle('is-error', !!msg); }
  function autosize(){ ta.style.height = '42px'; ta.style.height = Math.min(ta.scrollHeight, 168) + 'px'; }
  function refresh(){
    var n = ta.value.length;
    counter.textContent = n + '/' + MAX;
    counter.hidden = n < 70;
    counter.classList.toggle('is-max', n >= MAX);
    sendBtn.disabled = !(ta.value.trim() || hasFile());
    autosize();
  }
  function fmtSize(b){ return b > 1048576 ? (b / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; }

  function showFile(){
    if (!hasFile()) { attach.hidden = true; ta.placeholder = PH_TEXT; refresh(); return; }
    var f = fileInput.files[0];
    var okType = /^(image|video)[/]/.test(f.type || '');
    if (!okType || f.size > MAX_BYTES) {
      setNote(!okType ? 'Esse tipo de arquivo não é aceito. Envie uma imagem ou um vídeo.' : 'Arquivo muito grande. O máximo é 80 MB.');
      fileInput.value = '';
      attach.hidden = true; refresh(); return;
    }
    setNote('');
    document.getElementById('attach-name').textContent = f.name;
    document.getElementById('attach-meta').textContent = ((f.type || '').indexOf('video') === 0 ? 'Vídeo' : 'Imagem') + ', ' + fmtSize(f.size);
    attach.hidden = false;
    ta.placeholder = PH_FILE;
    refresh();
    ta.focus();
  }
  fileInput.addEventListener('change', showFile);
  document.getElementById('attach-remove').addEventListener('click', function(){ fileInput.value = ''; showFile(); });

  // Arrastar e soltar arquivo na barra
  ['dragenter','dragover'].forEach(function(ev){ form.addEventListener(ev, function(e){ e.preventDefault(); form.classList.add('is-drag'); }); });
  ['dragleave','drop'].forEach(function(ev){ form.addEventListener(ev, function(e){ e.preventDefault(); form.classList.remove('is-drag'); }); });
  form.addEventListener('drop', function(e){
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      try { fileInput.files = e.dataTransfer.files; showFile(); } catch (err) {}
    }
  });

  ta.addEventListener('input', refresh);
  ta.addEventListener('keydown', function(e){
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!sendBtn.disabled && prepare()) form.submit();
    }
  });
  form.addEventListener('submit', function(e){ if (!prepare()) e.preventDefault(); });

  // Um único campo: sem arquivo vai para /analyze-text, com arquivo vai para /analyze-file
  function prepare(){
    if (form.classList.contains('is-busy')) return false;
    var text = ta.value.trim();
    var f = hasFile() ? fileInput.files[0] : null;
    if (!text && !f) return false;
    if (f) {
      form.action = '/analyze-file';
      form.enctype = 'multipart/form-data';
      ta.name = 'caption';
      fileInput.disabled = false;
    } else {
      form.action = '/analyze-text';
      form.enctype = 'application/x-www-form-urlencoded';
      ta.name = 'content';
      fileInput.disabled = true;
    }
    showPending(text, f ? f.name : '');
    return true;
  }

  var timers = [];
  function showPending(text, fileName){
    body.classList.remove('is-home');
    body.classList.add('is-chat');
    var result = document.querySelector('.msg-result');
    if (result) result.hidden = true;
    document.getElementById('pending-text').textContent = text;
    document.getElementById('pending-file-name').textContent = fileName;
    document.getElementById('pending-file').hidden = !fileName;
    document.getElementById('pending').hidden = false;
    form.classList.add('is-busy');
    ta.readOnly = true;
    setTimeout(function(){ sendBtn.disabled = true; }, 0);
    toggleSide(false);

    var steps = [1,2,3,4,5].map(function(i){ return document.getElementById('ls' + i); });
    var delays = [0, 2000, 4000, 7000, 11000];
    timers.forEach(clearTimeout); timers = [];
    steps.forEach(function(s){ s.classList.remove('active','done'); });
    delays.forEach(function(d, i){
      timers.push(setTimeout(function(){
        if (i > 0) { steps[i-1].classList.remove('active'); steps[i-1].classList.add('done'); }
        steps[i].classList.add('active');
      }, d));
    });
    var thread = document.getElementById('thread');
    thread.scrollTop = 0;
  }
  window.ecoaShowPending = showPending;
  function resetComposer(){
    timers.forEach(clearTimeout);
    form.classList.remove('is-busy');
    ta.readOnly = false;
    fileInput.disabled = false;
    ta.name = 'content';
    refresh();
  }
  window.addEventListener('pageshow', function(e){
    if (e.persisted) {
      document.getElementById('pending').hidden = true;
      var result = document.querySelector('.msg-result');
      if (result) result.hidden = false;
      if (!result || !result.querySelector('.result-body').innerHTML.trim()) { body.classList.add('is-home'); body.classList.remove('is-chat'); }
      resetComposer();
    }
  });

  // Ditado por voz (quando o navegador suporta)
  var mic = document.getElementById('mic');
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { mic.hidden = true; }
  else {
    var rec = null, live = false;
    mic.addEventListener('click', function(){
      if (live && rec) { rec.stop(); return; }
      rec = new SR();
      rec.lang = 'pt-BR';
      rec.interimResults = true;
      var base = ta.value.trim() ? ta.value.trim() + ' ' : '';
      rec.onresult = function(ev){
        var t = '';
        for (var i = 0; i < ev.results.length; i++) t += ev.results[i][0].transcript;
        ta.value = (base + t).slice(0, MAX);
        refresh();
      };
      rec.onend = rec.onerror = function(){
        live = false; mic.classList.remove('is-live'); mic.setAttribute('aria-pressed', 'false');
      };
      try { rec.start(); live = true; mic.classList.add('is-live'); mic.setAttribute('aria-pressed', 'true'); } catch (err) {}
    });
  }

  // Menu lateral (celular)
  window.toggleSide = function(open){ body.classList.toggle('side-open', !!open); };
  document.addEventListener('keydown', function(e){ if (e.key === 'Escape') toggleSide(false); });

  // Exemplos e histórico
  window.fillExample = function(btn){
    ta.value = (btn.getAttribute('data-ex') || '').slice(0, MAX);
    refresh();
    ta.focus();
  };
  window.historyUse = function(btn){
    ta.value = (btn.getAttribute('data-text') || '').slice(0, MAX);
    refresh();
    toggleSide(false);
    ta.focus();
  };
  var EMPTY_HIST = '<div class="sidebar-empty">Suas verificações aparecem aqui.</div>';
  window.historyDel = function(id, btn){
    fetch('/historico/excluir', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: id }) })
      .then(function(){
        var el = btn.closest('.sidebar-item'); if (el) el.remove();
        var hb = document.getElementById('sidebar-body');
        if (hb && !hb.querySelector('.sidebar-item')) hb.innerHTML = EMPTY_HIST;
      }).catch(function(){});
  };
  window.historyClearAll = function(){
    fetch('/historico/limpar', { method: 'POST' })
      .then(function(){ document.getElementById('sidebar-body').innerHTML = EMPTY_HIST; })
      .catch(function(){});
  };

  refresh();
  if (body.classList.contains('is-home') && window.matchMedia('(min-width: 901px)').matches) ta.focus();

  // Carrossel de notícias do relatório
  var _carouselIdx = 0;
  function _visibleCount(){
    var w = (document.querySelector('.carousel-viewport') || document.body).getBoundingClientRect().width;
    if (w <= 520) return 1;
    if (w <= 700) return 2;
    return 3;
  }
  function newsGoTo(idx){
    var track = document.getElementById('news-track');
    if (!track) return;
    var slides = track.querySelectorAll('.news-slide');
    var dots = document.querySelectorAll('#news-dots .c-dot');
    if (!slides.length) return;
    var max = Math.max(0, slides.length - _visibleCount());
    _carouselIdx = Math.max(0, Math.min(idx, max));
    var slideW = slides[0].getBoundingClientRect().width + 12;
    track.style.transform = 'translateX(-' + (_carouselIdx * slideW) + 'px)';
    dots.forEach(function(d, i){ d.classList.toggle('active', i === _carouselIdx); });
    var prev = document.getElementById('carousel-prev');
    var next = document.getElementById('carousel-next');
    if (prev) prev.disabled = _carouselIdx === 0;
    if (next) next.disabled = _carouselIdx >= max;
  }
  window.newsGoTo = newsGoTo;
  window.newsCarousel = function(dir){ newsGoTo(_carouselIdx + dir); };
  setTimeout(function(){ newsGoTo(0); }, 50);
  window.addEventListener('resize', function(){ newsGoTo(_carouselIdx); });

  (function(){
    var track = document.getElementById('news-track');
    if (!track) return;
    var startX = 0, startIdx = 0, dragging = false, moved = false;
    function slideWidth(){ var s = track.querySelector('.news-slide'); return s ? s.getBoundingClientRect().width + 12 : 0; }
    function onDown(e){
      dragging = true; moved = false;
      startX = e.type === 'mousedown' ? e.clientX : e.touches[0].clientX;
      startIdx = _carouselIdx;
      track.style.transition = 'none';
      track.style.cursor = 'grabbing';
    }
    function onMove(e){
      if (!dragging) return;
      var x = e.type === 'mousemove' ? e.clientX : e.touches[0].clientX;
      var diff = startX - x;
      if (Math.abs(diff) > 5) moved = true;
      if (!moved) return;
      track.style.transform = 'translateX(-' + (startIdx * slideWidth() + diff) + 'px)';
      if (e.cancelable) e.preventDefault();
    }
    function onUp(e){
      if (!dragging) return;
      dragging = false;
      track.style.transition = '';
      track.style.cursor = 'grab';
      if (!moved) return;
      var x = e.type === 'mouseup' ? e.clientX : (e.changedTouches[0] || { clientX: startX }).clientX;
      var w = slideWidth();
      if (w) newsGoTo(startIdx + Math.round((startX - x) / w));
    }
    track.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    track.addEventListener('touchstart', onDown, { passive: true });
    track.addEventListener('touchmove', onMove, { passive: false });
    track.addEventListener('touchend', onUp);
    track.style.cursor = 'grab';
  })();
})();
</script>
</body>
</html>`;
}

// ══════════════════════════════════════════════════════════
// 🔐 ROTAS DE AUTENTICAÇÃO
// ══════════════════════════════════════════════════════════
app.get("/login", (req, res) => {
  if (req.session?.userId) return res.redirect("/");
  res.send(renderAuthPage({ mode: "login", notice: req.query.msg || "" }));
});

app.post("/login", rateLimit(8, 15*60000), (req, res) => {
  const { email = "", password = "" } = req.body;
  const user = findUserByEmail(email);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    logActivity(user?.id, email, "login_falhou", "", req); // 📋
    return res.send(renderAuthPage({ mode: "login", error: "E-mail ou senha incorretos.", email }));
  }
  req.session.userId = user.id;
  logActivity(user.id, user.email, "login", "", req); // 📋
  res.redirect("/");
});

app.get("/register", (req, res) => {
  if (req.session?.userId) return res.redirect("/");
  res.send(renderAuthPage({ mode: "register" }));
});

app.post("/register", rateLimit(5, 30*60000), (req, res) => {
  const { name = "", email = "", password = "" } = req.body;
  if (!name.trim() || !email.trim() || password.length < 6) {
    return res.send(renderAuthPage({ mode: "register", error: "Preencha todos os campos. Senha mínima de 6 caracteres.", email, name }));
  }
  if (req.body.consent !== "1") {
    return res.send(renderAuthPage({ mode: "register", error: "Para criar a conta, leia e aceite o Aviso de Privacidade.", email, name }));
  }
  // 🔒 [FIX] Validação de e-mail no servidor (o maxlength/type=email do HTML é contornável)
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim()) || email.length > 120) {
    return res.send(renderAuthPage({ mode: "register", error: "E-mail inválido.", email, name }));
  }
  if (findUserByEmail(email)) {
    return res.send(renderAuthPage({ mode: "register", error: "Este e-mail já está cadastrado. Faça login.", email, name }));
  }
  try {
    const id = createUser({ name, email, password, consent: true, researchConsent: req.body.research === "1" });
    req.session.userId = id;
    logActivity(id, email, "registro", "conta nova", req); // 📋
    res.redirect("/");
  } catch (e) {
    console.error("Registro:", e.message);
    res.send(renderAuthPage({ mode: "register", error: "Erro ao criar conta. Tente novamente.", email, name }));
  }
});

app.get("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/login"));
});

// ══════════════════════════════════════════════════════════
// 📧 RECUPERAÇÃO DE SENHA (token de uso único, válido por 1h)
// ══════════════════════════════════════════════════════════
db.exec(`CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
)`);
setInterval(() => {
  try { db.prepare("DELETE FROM password_resets WHERE expires_at < ?").run(Date.now()); } catch (_) {}
}, 3600000).unref();

function hashResetToken(t) { return crypto.createHash("sha256").update(t).digest("hex"); }
function findValidReset(token) {
  const row = db.prepare("SELECT * FROM password_resets WHERE token_hash = ?").get(hashResetToken(token));
  if (!row || row.used || row.expires_at < Date.now()) return null;
  return row;
}

app.get("/esqueci", (req, res) => {
  if (req.session?.userId) return res.redirect("/");
  res.send(renderAuthPage({ mode: "esqueci" }));
});

app.post("/esqueci", rateLimit(5, 30 * 60000), async (req, res) => {
  const email = String(req.body.email || "").trim();
  const user = findUserByEmail(email);
  // Resposta SEMPRE igual (não revela se o e-mail existe — evita enumeração)
  const generic = "Se este e-mail estiver cadastrado, enviamos um link de redefinição válido por 1 hora. Confira também o spam.";
  if (user) {
    try {
      const token = crypto.randomBytes(32).toString("hex");
      db.prepare("DELETE FROM password_resets WHERE user_id = ?").run(user.id); // invalida links antigos
      db.prepare("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?,?,?)")
        .run(hashResetToken(token), user.id, Date.now() + 3600000);
      const link = `${CONFIG.APP_URL}/redefinir?token=${token}`;
      await sendResetEmail(user.email, link);
      logActivity(user.id, user.email, "senha_reset_solicitado", mailer ? "e-mail enviado" : "link no log (SMTP off)", req);
    } catch (e) { console.error("[Reset]", e.message); }
  } else {
    logActivity(null, email, "senha_reset_solicitado", "e-mail não cadastrado", req);
  }
  res.send(renderAuthPage({ mode: "esqueci", notice: generic }));
});

app.get("/redefinir", (req, res) => {
  const token = String(req.query.token || "");
  if (!token || !findValidReset(token)) {
    return res.send(renderAuthPage({ mode: "esqueci", error: "Link inválido ou expirado. Solicite um novo abaixo." }));
  }
  res.send(renderAuthPage({ mode: "redefinir", token }));
});

app.post("/redefinir", (req, res) => {
  const { token = "", password = "", confirm = "" } = req.body;
  const reset = findValidReset(token);
  if (!reset) {
    return res.send(renderAuthPage({ mode: "esqueci", error: "Link inválido ou expirado. Solicite um novo abaixo." }));
  }
  if (password.length < 6) {
    return res.send(renderAuthPage({ mode: "redefinir", token, error: "A nova senha deve ter no mínimo 6 caracteres." }));
  }
  if (password !== confirm) {
    return res.send(renderAuthPage({ mode: "redefinir", token, error: "As senhas não conferem." }));
  }
  const user = findUserById(reset.user_id);
  if (!user) return res.send(renderAuthPage({ mode: "esqueci", error: "Conta não encontrada." }));
  updateUserPassword(user.id, password);
  db.prepare("UPDATE password_resets SET used = 1 WHERE token_hash = ?").run(hashResetToken(token));
  // 🔒 Derruba TODAS as sessões ativas do usuário (se alguém estava logado indevidamente, cai)
  db.prepare("DELETE FROM sessions WHERE sess LIKE ?").run(`%"userId":${user.id}%`);
  logActivity(user.id, user.email, "senha_redefinida", "via link de recuperação", req);
  res.redirect("/login?msg=" + encodeURIComponent("Senha redefinida com sucesso! Entre com a nova senha."));
});

// ══════════════════════════════════════════════════════════
// ⚙️ ROTAS: CONTA (configurações)
// ══════════════════════════════════════════════════════════
app.get("/conta", requireAuth, (req, res) => {
  res.send(renderContaPage(req.user, req.query));
});

app.post("/conta/perfil", requireAuth, (req, res) => {
  const name = (req.body.name || "").trim();
  if (name.length < 2 || name.length > 80) {
    return res.redirect("/conta?erro=" + encodeURIComponent("Nome deve ter entre 2 e 80 caracteres."));
  }
  updateUserName(req.user.id, name);
  res.redirect("/conta?ok=perfil");
});

app.post("/conta/senha", requireAuth, (req, res) => {
  const { current = "", password = "", confirm = "" } = req.body;
  const full = getUserWithHash(req.user.id);
  if (!bcrypt.compareSync(current, full.password_hash)) {
    return res.redirect("/conta?erro=" + encodeURIComponent("Senha atual incorreta."));
  }
  if (password.length < 6) {
    return res.redirect("/conta?erro=" + encodeURIComponent("Nova senha deve ter no mínimo 6 caracteres."));
  }
  if (password !== confirm) {
    return res.redirect("/conta?erro=" + encodeURIComponent("As senhas não conferem."));
  }
  updateUserPassword(req.user.id, password);
  res.redirect("/conta?ok=senha");
});

// 🔴 [NOVO] Exclusão da própria conta (exige senha)
app.post("/conta/excluir", requireAuth, async (req, res) => {
  const { password = "" } = req.body;
  const full = getUserWithHash(req.user.id);
  if (!bcrypt.compareSync(password, full.password_hash)) {
    return res.redirect("/conta?erro=" + encodeURIComponent("Senha incorreta. Conta não excluída."));
  }
  logActivity(req.user.id, req.user.email, "conta_excluida", "auto-exclusão pelo usuário", req); // 📋
  console.log(`[Conta] Exclusão: ${req.user.email} (id ${req.user.id})`);
  deleteUser(req.user.id);
  req.session.destroy(() => res.redirect("/login?msg=" + encodeURIComponent("Conta excluída com sucesso.")));
});

// ══════════════════════════════════════════════════════════
// ROTAS DA APLICAÇÃO (protegidas)
// ══════════════════════════════════════════════════════════
app.get("/", requireAuth, async (req, res) => res.send(renderPage("", req.user)));

app.post("/analyze-text", requireAuth, async (req, res) => {
  const t0 = Date.now();
  const content = (req.body.content||"").trim().slice(0, 2000);
  const urls = extractUrls(content);
  const kind = urls.length > 0 ? "LINK" : "TEXTO";
  try {
    if (!content) return res.send(renderPage(`<div class="no-result">Envie algum texto ou link.</div>`, req.user));
    const result = urls.length > 0 ? await analyzeLink(urls[0]) : await analyzeText(content, { confirmed: req.body.confirmed === "1" });
    if (result.status === "needs_clarification") {
      logCheckEvent({ userId: req.user.id, channel: "web", inputType: "texto", status: "needs_clarification", result, durationMs: Date.now() - t0 });
      return res.send(renderPage(formatClarificationHtml(result), req.user));
    }
    incrementUsage(req.user.id); // conta a verificação
    const h = addHistory(req.user.id, content, kind,
      { verdict: result.verdict, summary: result.summary, resultJson: serializeResultForHistory(result) });
    logActivity(req.user.id, req.user.email, "verificacao", kind, req); // v1.1.0: sem o texto da mensagem
    logCheckEvent({ userId: req.user.id, channel: "web", status: "ok", result, repeated: h.repeated });
    res.send(renderPage(formatResultHtml(result), req.user));
  } catch(e) {
    console.error(e);
    logCheckEvent({ userId: req.user.id, channel: "web", inputType: kind.toLowerCase(), status: "error", durationMs: Date.now() - t0, errorStage: e.stage || "server" });
    res.send(renderPage(`<div class="no-result">${escapeHtml(e instanceof LlmError ? e.message : "Erro: " + (e.message||"erro desconhecido"))}</div>`, req.user));
  }
});

// 🔒 [FIX] Wrapper do multer: erros de limite/tipo viram mensagem amigável em vez de crash
function uploadSafe(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (err) {
      const msg = err.code === "LIMIT_FILE_SIZE" ? "Arquivo muito grande. O máximo é 80MB." : (err.message || "Erro no upload.");
      return res.send(renderPage(`<div class="no-result">${escapeHtml(msg)}</div>`, req.user));
    }
    next();
  });
}

app.post("/analyze-file", requireAuth, uploadSafe, async (req, res) => {
  let filePath = req.file?.path;
  try {
    if (!req.file) return res.send(renderPage(`<div class="no-result">Nenhum arquivo enviado.</div>`, req.user));
    const caption = req.body.caption||"";
    const mime = req.file.mimetype||"";
    let result;
    if (mime.startsWith("image/")) result = await analyzeImage(filePath, caption);
    else if (mime.startsWith("video/")) result = await analyzeVideo(filePath, caption);
    else return res.send(renderPage(`<div class="no-result">Tipo não suportado. Envie imagem ou vídeo.</div>`, req.user));
    incrementUsage(req.user.id); // conta a verificação
    const h = addHistory(req.user.id, caption || req.file.originalname || "mídia", "MÍDIA",
      { verdict: result.verdict, summary: result.summary, resultJson: serializeResultForHistory(result) });
    logActivity(req.user.id, req.user.email, "verificacao", `MÍDIA (${mime})`, req); // v1.1.0: sem nome do arquivo nem legenda
    logCheckEvent({ userId: req.user.id, channel: "web", status: "ok", result, repeated: h.repeated });
    res.send(renderPage(formatResultHtml(result), req.user));
  } catch(e) {
    console.error(e);
    logCheckEvent({ userId: req.user.id, channel: "web", inputType: "midia", status: "error", errorStage: e.stage || "server" });
    res.send(renderPage(`<div class="no-result">${escapeHtml(e instanceof LlmError ? e.message : "Erro: " + (e.message||"erro desconhecido"))}</div>`, req.user));
  } finally {
    if (filePath) await cleanup(filePath);
  }
});

// Healthcheck para o Railway
app.get("/health", (_req, res) => res.json({ status: "ok", version: CONFIG.APP_VERSION }));

// v1.1.0: aviso de privacidade (público) e aceite para contas antigas
app.get("/privacidade", (req, res) => res.send(renderPrivacyPage()));
app.get("/consentimento", requireAuth, (req, res) => res.send(renderConsentPage(req.user, req.query.erro || "")));
app.post("/consentimento", requireAuth, (req, res) => {
  if (req.body.consent !== "1") return res.redirect("/consentimento?erro=" + encodeURIComponent("Para continuar, aceite o Aviso de Privacidade."));
  recordConsent(req.user.id, req.body.research === "1");
  logActivity(req.user.id, req.user.email, "consentimento", `versão ${CONFIG.PRIVACY_VERSION}`, req);
  res.redirect("/");
});

// 📜 [NOVO] Gerenciar histórico (sempre restrito ao próprio usuário)
// 📜 [NOVO] Reabrir uma verificação salva (sem gastar crédito)
app.get("/historico/ver/:id", requireAuth, (req, res) => {
  const result = getHistoryResult(req.user.id, Number(req.params.id));
  if (!result) return res.redirect("/");
  res.send(renderPage(formatResultHtml(result), req.user));
});

app.post("/historico/excluir", requireAuth, (req, res) => {
  const id = Number(req.body?.id);
  if (id) delHistoryItem(req.user.id, id);
  res.json({ ok: true });
});
app.post("/historico/limpar", requireAuth, (req, res) => {
  clearHistory(req.user.id);
  res.json({ ok: true });
});

// ══════════════════════════════════════════════════════════
// 👑 PAINEL ADMIN (apenas e-mails em ADMIN_EMAILS)
// ══════════════════════════════════════════════════════════
function requireAdmin(req, res, next) {
  if (!isAdmin(req.user)) return res.redirect("/");
  next();
}

app.get("/admin", requireAuth, requireAdmin, (req, res) => {
  const q = String(req.query.q || "").trim();
  let users;
  if (q) {
    users = db.prepare(`
      SELECT u.id, u.name, u.email, u.created_at,
             COALESCE(m.count, 0) AS month_usage,
             COALESCE(t.total, 0) AS total_usage
      FROM users u
      LEFT JOIN usage m ON m.user_id = u.id AND m.month = ?
      LEFT JOIN (SELECT user_id, SUM(count) AS total FROM usage GROUP BY user_id) t ON t.user_id = u.id
      WHERE u.email LIKE ? OR u.name LIKE ?
      ORDER BY u.id DESC LIMIT 100
    `).all(currentMonth(), `%${q}%`, `%${q}%`);
  } else {
    users = db.prepare(`
      SELECT u.id, u.name, u.email, u.created_at,
             COALESCE(m.count, 0) AS month_usage,
             COALESCE(t.total, 0) AS total_usage
      FROM users u
      LEFT JOIN usage m ON m.user_id = u.id AND m.month = ?
      LEFT JOIN (SELECT user_id, SUM(count) AS total FROM usage GROUP BY user_id) t ON t.user_id = u.id
      ORDER BY u.id DESC LIMIT 100
    `).all(currentMonth());
  }
  const stats = {
    total: db.prepare("SELECT COUNT(*) c FROM users").get().c,
    verifMes: db.prepare("SELECT COALESCE(SUM(count),0) c FROM usage WHERE month = ?").get(currentMonth()).c,
    verifHoje: db.prepare("SELECT COUNT(*) c FROM activity_log WHERE action = 'verificacao' AND created_at >= ?").get(new Date().toISOString().slice(0,10)).c,
    verifTotal: db.prepare("SELECT COALESCE(SUM(count),0) c FROM usage").get().c,
    pesquisas: db.prepare("SELECT COUNT(*) c FROM history").get().c
  };
  let msg = "";
  if (req.query.ok === "excluido") msg = `<div class="msg-ok">✓ Usuário excluído.</div>`;
  if (req.query.erro) msg = `<div class="msg-err">${escapeHtml(req.query.erro)}</div>`;
  if (req.query.pushsent) msg = `<div class="msg-ok">🔔 Notificação disparada: ${escapeHtml(req.query.pushsent)}</div>`;

  const td = `padding:9px 8px; border-top:1px solid #E6E8EC; vertical-align:middle;`;
  const rows = users.map(u => `
    <tr>
      <td style="${td} color:#6B7280;">#${u.id}</td>
      <td style="${td} color:#14171C; white-space:nowrap;">${escapeHtml(u.name)}${isAdmin(u) ? ' <span style="color:#9A7400;">👑</span>' : ''}</td>
      <td style="${td}">${escapeHtml(u.email)}</td>
      <td style="${td} text-align:right;">${u.month_usage}</td>
      <td style="${td} text-align:right; color:#6B7280;">${u.total_usage}</td>
      <td style="${td} color:#6B7280; font-size:12px; white-space:nowrap;">${new Date(u.created_at).toLocaleDateString("pt-BR")}</td>
      <td style="${td} white-space:nowrap;">
        <a href="/admin/exportar/usuario/${u.id}" style="color:#2560CC; font-size:12px; margin-right:10px;">Baixar</a>
        <a href="/admin/logs?email=${encodeURIComponent(u.email)}" style="color:#2560CC; font-size:12px; margin-right:10px;">Logs</a>
        <form method="post" action="/admin/excluir" style="display:inline;" onsubmit="return confirm('Excluir ${escapeHtml(u.email)}? Esta ação apaga a conta e todo o histórico dela.');">
          <input type="hidden" name="user_id" value="${u.id}">
          <button type="submit" style="background:none; border:none; color:#C62828; font-size:12px; cursor:pointer; padding:0;">Excluir</button>
        </form>
      </td>
    </tr>`).join("");

  const pushDevices = db.prepare("SELECT COUNT(*) AS c FROM push_tokens").get().c;
  const content = `
  <div class="page-title">👑 Admin</div>
  <div class="page-sub">Gestão de usuários, dados e atividades. <a href="/admin/logs" style="color:#2560CC;">Ver todos os logs →</a></div>
  ${msg}
  <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:12px; margin-bottom:24px;">
    ${[["Contas", stats.total],["Verif. no mês", stats.verifMes],["Verif. hoje", stats.verifHoje],["Verif. no total", stats.verifTotal],["Pesquisas salvas", stats.pesquisas],["Aparelhos 🔔", pushDevices]].map(([label,val]) => `
    <div class="card" style="margin:0; padding:16px; text-align:center;">
      <div style="font-size:28px; font-weight:700; color:#2560CC;">${val}</div>
      <div style="font-size:11px; color:#6B7280; text-transform:uppercase; letter-spacing:0.06em;">${label}</div>
    </div>`).join("")}
  </div>

  <!-- 📥 EXPORTAÇÃO DE DADOS -->
  <div class="card" style="margin-bottom:24px;">
    <div class="card-title">📥 Baixar dados</div>
    <div style="color:#6B7280; font-size:14px; margin-bottom:16px;">
      Os arquivos CSV abrem direto no Excel ou no Google Planilhas. O JSON traz tudo junto, para backup ou análise.
      O histórico guarda as ${MAX_HISTORY_PER_USER} pesquisas mais recentes de cada usuário.
    </div>
    <div style="display:flex; flex-wrap:wrap; gap:10px;">
      <a class="btn" href="/admin/exportar/usuarios" style="text-decoration:none; display:inline-block;">Usuários (CSV)</a>
      <a class="btn" href="/admin/exportar/pesquisas" style="text-decoration:none; display:inline-block;">Pesquisas (CSV)</a>
      <a class="btn" href="/admin/exportar/logs" style="text-decoration:none; display:inline-block;">Logs (CSV)</a>
      <a class="btn" href="/admin/exportar/tudo" style="text-decoration:none; display:inline-block; background:#0F1217;">Tudo (JSON)</a>
      <a class="btn" href="/admin/exportar/tudo?completo=1" style="text-decoration:none; display:inline-block; background:transparent; color:#2560CC; border:1px solid #2560CC;">Tudo + relatórios completos (JSON)</a>
    </div>
  </div>

  <!-- 🔔 DISPARADOR DE NOTIFICAÇÕES -->
  <div class="card" style="margin-bottom:24px;">
    <div style="font-size:18px; font-weight:700; text-transform:uppercase; letter-spacing:1px; margin-bottom:4px;">🔔 Disparar notificação</div>
    <div style="color:#6B7280; font-size:14px; margin-bottom:14px;">Envia push para os aparelhos com o app instalado (${pushDevices} registrado${pushDevices === 1 ? "" : "s"}).</div>
    <form method="post" action="/admin/notificacoes" style="display:grid; grid-template-columns:1fr; gap:12px;">
      <input type="hidden" name="back" value="admin">
      <div style="grid-column:1 / -1;">
        <input name="title" maxlength="80" required placeholder="Título (ex.: Nova checagem em destaque)"
          style="width:100%; background:#F4F6F9; border:1px solid #E6E8EC; color:#14171C; font-family:inherit; font-size:15px; padding:10px 12px; border-radius:2px;">
      </div>
      <div style="grid-column:1 / -1;">
        <textarea name="body" maxlength="220" required placeholder="Mensagem (até 220 caracteres)"
          style="width:100%; min-height:70px; resize:vertical; background:#F4F6F9; border:1px solid #E6E8EC; color:#14171C; font-family:inherit; font-size:15px; padding:10px 12px; border-radius:2px;"></textarea>
      </div>
      <button type="submit" style="background:#C62828; color:#FFFFFF; border:0; padding:12px; font-family:inherit; font-size:14px; font-weight:700; text-transform:uppercase; letter-spacing:2px; cursor:pointer; border-radius:2px;">Disparar</button>
    </form>
  </div>
  <div class="card" style="overflow-x:auto;">
    <div class="card-title" style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
      <span>Usuários ${q ? `— busca: "${escapeHtml(q)}" (${users.length})` : `(${users.length})`}</span>
      <form method="get" action="/admin" style="display:flex; gap:6px;">
        <input type="text" name="q" value="${escapeHtml(q)}" placeholder="Buscar nome ou e-mail..." style="background:#F4F6F9; border:1px solid #E3E6EB; color:#14171C; padding:7px 12px; border-radius:2px; font-size:13px; width:220px;">
        <button type="submit" style="background:#EEF1F5; border:1px solid #D5D9E0; color:#3F4652; padding:7px 14px; border-radius:2px; font-size:12px; cursor:pointer;">Buscar</button>
        ${q ? '<a href="/admin" style="align-self:center; color:#6B7280; font-size:12px;">limpar</a>' : ''}
      </form>
    </div>
    <table style="width:100%; border-collapse:collapse; font-size:13px;">
      <thead>
        <tr style="color:#6B7280; text-transform:uppercase; font-size:11px; letter-spacing:0.08em; text-align:left;">
          <th style="padding:8px;">ID</th><th style="padding:8px;">Nome</th><th style="padding:8px;">E-mail</th><th style="padding:8px; text-align:right;">Mês</th><th style="padding:8px; text-align:right;">Total</th><th style="padding:8px;">Criada</th><th style="padding:8px;">Ações</th>
        </tr>
      </thead>
      <tbody style="color:#4A5260;">${rows || `<tr><td colspan="7" style="padding:20px; text-align:center; color:#6B7280;">Nenhum usuário encontrado.</td></tr>`}</tbody>
    </table>
  </div>`;
  res.send(renderSubPage("Admin", content, req.user));
});

// 🔔 [NOVO] Disparador de notificações (admin)
app.get("/admin/notificacoes", requireAuth, requireAdmin, (req, res) => {
  const total = db.prepare("SELECT COUNT(*) AS c FROM push_tokens").get().c;
  const sent = String(req.query.sent || "");
  res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Notificações — Ecoa Saúde Admin</title>
  <link href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>
    :root { --bg:#FFFFFF; --card:#F6F7F9; --line:#E6E8EC; --dim:#6B7280; --fg:#14171C; --red:#C62828; }
    * { box-sizing:border-box; margin:0; }
    body { background:var(--bg); color:var(--fg); padding:32px 16px; }
    .wrap { max-width:560px; margin:0 auto; }
    h1 { font-size:30px; text-transform:uppercase; letter-spacing:1px; }
    h1 span { color:var(--red); }
    .meta { color:var(--dim); margin:8px 0 24px; font-size:16px; }
    .card { background:var(--card); border:1px solid var(--line); padding:20px; }
    label { display:block; font-size:13px; text-transform:uppercase; letter-spacing:1px; color:var(--dim); margin:14px 0 6px; }
    input, textarea, select { width:100%; background:#F4F6F9; border:1px solid var(--line); color:var(--fg);
      font-family:inherit; font-size:17px; padding:10px 12px; border-radius:2px; }
    textarea { min-height:90px; resize:vertical; }
    button { margin-top:20px; width:100%; background:var(--red); color:#FFFFFF; border:0; padding:14px;
      font-family:inherit; font-size:16px; font-weight:700; text-transform:uppercase; letter-spacing:2px; cursor:pointer; border-radius:2px; }
    .ok { background:#E8F5EE; border:1px solid #2E8B57; color:#2E8B57; padding:12px; margin-bottom:16px; font-size:15px; }
    a { color:var(--dim); font-size:14px; }
  </style></head><body><div class="wrap">
    <h1>Ecoa Saúde — Notificações</h1>
    <div class="meta">${total} aparelho(s) registrados</div>
    ${sent ? `<div class="ok">✓ Disparo concluído: ${escapeHtml(sent)}</div>` : ""}
    <div class="card">
      <form method="post" action="/admin/notificacoes">
        <label>Título</label>
        <input name="title" maxlength="80" required placeholder="Ex.: Nova checagem em destaque">
        <label>Mensagem</label>
        <textarea name="body" maxlength="220" required placeholder="Ex.: O boato sobre X foi verificado. Abra e veja as fontes."></textarea>
        <button type="submit">Disparar notificação para todos</button>
      </form>
    </div>
    <p style="margin-top:16px;"><a href="/admin">← Voltar ao painel</a></p>
  </div></body></html>`);
});

app.post("/admin/notificacoes", requireAuth, requireAdmin, async (req, res) => {
  const title = String(req.body?.title || "").trim().slice(0, 80);
  const body = String(req.body?.body || "").trim().slice(0, 220);
  if (!title || !body) return res.redirect("/admin/notificacoes");

  const rows = db.prepare("SELECT token FROM push_tokens").all();

  const messages = rows.map(r => ({
    to: r.token, sound: "default", title, body,
    data: { source: "verifacts-admin" }
  }));
  const result = messages.length ? await sendExpoPush(messages) : { ok: 0, fail: 0 };
  logActivity(req.user.id, req.user.email, "push_admin", `"${title}" → todos: ${result.ok} ok, ${result.fail} falhas`, req);
  const report = `${result.ok} enviada(s), ${result.fail} falha(s)`;
  if (req.body?.back === "admin") return res.redirect("/admin?pushsent=" + encodeURIComponent(report));
  res.redirect("/admin/notificacoes?sent=" + encodeURIComponent(report));
});

// 👑 Excluir usuário pelo painel
app.post("/admin/excluir", requireAuth, requireAdmin, async (req, res) => {
  const userId = Number(req.body.user_id);
  if (userId === req.user.id) return res.redirect("/admin?erro=" + encodeURIComponent("Você não pode excluir a própria conta pelo painel."));
  const target = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
  if (!target) return res.redirect("/admin?erro=" + encodeURIComponent("Usuário não encontrado."));
  logActivity(userId, target.email, "admin_conta_excluida", `por ${req.user.email}`, req);
  deleteUser(userId);
  db.prepare("DELETE FROM sessions WHERE sess LIKE ?").run(`%"userId":${userId}%`); // derruba sessões ativas do excluído
  console.log(`[Admin] ${req.user.email} excluiu ${target.email}`);
  res.redirect("/admin?ok=excluido");
});

// 👑 Visualizador de logs com filtros
app.get("/admin/logs", requireAuth, requireAdmin, (req, res) => {
  const email = String(req.query.email || "").trim();
  const action = String(req.query.action || "").trim();
  let where = [], params = [];
  if (email) { where.push("email LIKE ?"); params.push(`%${email}%`); }
  if (action) { where.push("action = ?"); params.push(action); }
  const logs = db.prepare(`
    SELECT * FROM activity_log ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY id DESC LIMIT 200
  `).all(...params);
  const actions = db.prepare("SELECT DISTINCT action FROM activity_log ORDER BY action").all().map(r => r.action);

  const badgeColor = (a) => {
    if (a === "verificacao") return "#2560CC";
    if (a === "login" || a === "registro") return "#2E8B57";
    if (a.includes("falhou") || a.includes("excluida")) return "#C62828";
    if (a.includes("plano") || a.includes("assinatura")) return "#9c6bff";
    return "#888";
  };
  const td = `padding:8px; border-top:1px solid #E6E8EC; vertical-align:top;`;
  const rows = logs.map(l => `
    <tr>
      <td style="${td} color:#6B7280; white-space:nowrap; font-size:12px;">${new Date(l.created_at).toLocaleString("pt-BR", {dateStyle:"short", timeStyle:"medium"})}</td>
      <td style="${td} white-space:nowrap;">${l.email ? `<a href="/admin/logs?email=${encodeURIComponent(l.email)}" style="color:#4A5260;">${escapeHtml(l.email)}</a>` : `<span style="color:#6B7280;">—</span>`}</td>
      <td style="${td}"><span style="background:${badgeColor(l.action)}20; color:${badgeColor(l.action)}; padding:3px 9px; border-radius:10px; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; white-space:nowrap;">${escapeHtml(l.action)}</span></td>
      <td style="${td} color:#5B6370; font-size:12px; word-break:break-word; max-width:400px;">${escapeHtml(l.details || "")}</td>
      <td style="${td} color:#6B7280; font-size:11px; white-space:nowrap;">${escapeHtml(l.ip || "")}</td>
    </tr>`).join("");

  const content = `
  <div class="page-title">📋 Logs de Atividade</div>
  <div class="page-sub"><a href="/admin" style="color:#2560CC;">← Voltar ao painel</a> · Últimos 200 registros${email || action ? " (filtrados)" : ""}.</div>
  <div class="card" style="overflow-x:auto;">
    <div class="card-title" style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
      <span>Atividades (${logs.length})</span>
      <form method="get" action="/admin/logs" style="display:flex; gap:6px; flex-wrap:wrap;">
        <input type="text" name="email" value="${escapeHtml(email)}" placeholder="Filtrar por e-mail..." style="background:#F4F6F9; border:1px solid #E3E6EB; color:#14171C; padding:7px 12px; border-radius:2px; font-size:13px; width:190px;">
        <select name="action" style="background:#F4F6F9; border:1px solid #E3E6EB; color:#3F4652; padding:7px 10px; border-radius:2px; font-size:13px;">
          <option value="">Todas as ações</option>
          ${actions.map(a => `<option value="${escapeHtml(a)}" ${a === action ? "selected" : ""}>${escapeHtml(a)}</option>`).join("")}
        </select>
        <button type="submit" style="background:#EEF1F5; border:1px solid #D5D9E0; color:#3F4652; padding:7px 14px; border-radius:2px; font-size:12px; cursor:pointer;">Filtrar</button>
        ${email || action ? '<a href="/admin/logs" style="align-self:center; color:#6B7280; font-size:12px;">limpar</a>' : ''}
      </form>
    </div>
    <table style="width:100%; border-collapse:collapse; font-size:13px;">
      <thead>
        <tr style="color:#6B7280; text-transform:uppercase; font-size:11px; letter-spacing:0.08em; text-align:left;">
          <th style="padding:8px;">Quando</th><th style="padding:8px;">Usuário</th><th style="padding:8px;">Ação</th><th style="padding:8px;">Detalhes</th><th style="padding:8px;">IP</th>
        </tr>
      </thead>
      <tbody style="color:#4A5260;">${rows || `<tr><td colspan="5" style="padding:20px; text-align:center; color:#6B7280;">Nenhum log ainda.</td></tr>`}</tbody>
    </table>
  </div>`;
  res.send(renderSubPage("Admin", content, req.user));
});


// ══════════════════════════════════════════════════════════
// 📥 EXPORTAÇÃO DE DADOS (somente admin)
// ══════════════════════════════════════════════════════════
const VERDICT_LABELS = {
  provavelmente_falso: "Provavelmente falso",
  suspeito: "Suspeito",
  nao_verificado: "Não verificado",
  provavelmente_verdadeiro: "Provavelmente verdadeiro"
};

function csvCell(v) {
  let t = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@]/.test(t)) t = "'" + t; // impede que o Excel leia o texto como fórmula
  return '"' + t.replace(/"/g, '""') + '"';
}
function toCsv(cols, rows) {
  const head = cols.map(c => csvCell(c.label)).join(";");
  const body = rows.map(r => cols.map(c => csvCell(c.get ? c.get(r) : r[c.key])).join(";"));
  return "\uFEFF" + [head, ...body].join("\r\n") + "\r\n"; // BOM = acentos certos no Excel
}
function fileStamp() {
  return new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
}
function sendDownload(res, filename, mime, body) {
  res.setHeader("Content-Type", `${mime}; charset=utf-8`);
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(body);
}
function brDateTime(v) {
  if (!v) return "";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString("pt-BR");
}

function exportUsers() {
  return db.prepare(`
    SELECT u.id, u.name, u.email, u.created_at,
           COALESCE(m.count, 0) AS month_usage,
           COALESCE(t.total, 0) AS total_usage,
           (SELECT COUNT(*) FROM history h WHERE h.user_id = u.id) AS historico,
           (SELECT MAX(h2.created_at) FROM history h2 WHERE h2.user_id = u.id) AS ultima_pesquisa,
           (SELECT MAX(a.created_at) FROM activity_log a WHERE a.user_id = u.id AND a.action = 'login') AS ultimo_login
    FROM users u
    LEFT JOIN usage m ON m.user_id = u.id AND m.month = ?
    LEFT JOIN (SELECT user_id, SUM(count) AS total FROM usage GROUP BY user_id) t ON t.user_id = u.id
    ORDER BY u.id
  `).all(currentMonth());
}

function exportHistory(userId = null) {
  const base = `
    SELECT h.id, h.user_id, u.name AS user_name, u.email AS user_email,
           h.created_at, h.type, h.verdict, h.summary, h.text
    FROM history h LEFT JOIN users u ON u.id = h.user_id`;
  return userId
    ? db.prepare(base + " WHERE h.user_id = ? ORDER BY h.id DESC").all(userId)
    : db.prepare(base + " ORDER BY h.user_id ASC, h.id DESC").all();
}

function exportLogs(userId = null) {
  return userId
    ? db.prepare("SELECT * FROM activity_log WHERE user_id = ? ORDER BY id DESC").all(userId)
    : db.prepare("SELECT * FROM activity_log ORDER BY id DESC").all();
}

// 📥 Usuários (CSV)
app.get("/admin/exportar/usuarios", requireAuth, requireAdmin, (req, res) => {
  const rows = exportUsers();
  const csv = toCsv([
    { label: "ID", key: "id" },
    { label: "Nome", key: "name" },
    { label: "E-mail", key: "email" },
    { label: "Conta criada em", get: r => brDateTime(r.created_at) },
    { label: "Verificações no mês", key: "month_usage" },
    { label: "Verificações no total", key: "total_usage" },
    { label: "Pesquisas salvas", key: "historico" },
    { label: "Última pesquisa", get: r => brDateTime(r.ultima_pesquisa) },
    { label: "Último login", get: r => brDateTime(r.ultimo_login) }
  ], rows);
  logActivity(req.user.id, req.user.email, "admin_exportou", `usuários (${rows.length} linhas)`, req);
  sendDownload(res, `ecoa-saude-usuarios-${fileStamp()}.csv`, "text/csv", csv);
});

// 📥 Pesquisas de todos (CSV) — ou de um usuário com ?user_id=
app.get("/admin/exportar/pesquisas", requireAuth, requireAdmin, (req, res) => {
  const userId = req.query.user_id ? Number(req.query.user_id) : null;
  const rows = exportHistory(userId);
  const csv = toCsv([
    { label: "ID", key: "id" },
    { label: "Usuário (ID)", key: "user_id" },
    { label: "Nome", key: "user_name" },
    { label: "E-mail", key: "user_email" },
    { label: "Quando", get: r => brDateTime(r.created_at) },
    { label: "Tipo", key: "type" },
    { label: "Veredito", get: r => VERDICT_LABELS[r.verdict] || r.verdict || "" },
    { label: "Resumo", key: "summary" },
    { label: "O que foi pesquisado", key: "text" }
  ], rows);
  logActivity(req.user.id, req.user.email, "admin_exportou", `pesquisas (${rows.length} linhas)`, req);
  sendDownload(res, `ecoa-saude-pesquisas-${fileStamp()}.csv`, "text/csv", csv);
});

// v1.1.0: eventos de verificação (sem texto das mensagens), para pesquisa e para medir tempos, custos e falhas
app.get("/admin/exportar/eventos", requireAuth, requireAdmin, (req, res) => {
  const rows = db.prepare("SELECT * FROM check_events ORDER BY id ASC").all();
  const cols = Object.keys(rows[0] || { id: 0 }).map(k => ({ label: k, key: k }));
  logActivity(req.user.id, req.user.email, "admin_exportou", `eventos (${rows.length} linhas)`, req);
  sendDownload(res, `ecoa-saude-eventos-${fileStamp()}.csv`, "text/csv", toCsv(cols, rows));
});

// v1.1.0: perguntas sem nome nem e-mail, só de quem aceitou o uso em pesquisa (identificador aleatório por pessoa)
app.get("/admin/exportar/pesquisa-anonima", requireAuth, requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT u.research_id, h.created_at, h.last_checked_at, h.repeat_count, h.type, h.verdict, h.text
    FROM history h JOIN users u ON u.id = h.user_id WHERE u.research_consent = 1 ORDER BY h.id ASC`).all();
  const csv = toCsv([
    { label: "Pessoa (id aleatório)", key: "research_id" },
    { label: "Primeira consulta", key: "created_at" },
    { label: "Última consulta", key: "last_checked_at" },
    { label: "Repetições", key: "repeat_count" },
    { label: "Tipo", key: "type" },
    { label: "Veredito", get: r => VERDICT_LABELS[r.verdict] || r.verdict || "" },
    { label: "Pergunta", key: "text" }
  ], rows);
  logActivity(req.user.id, req.user.email, "admin_exportou", `pesquisa anônima (${rows.length} linhas)`, req);
  sendDownload(res, `ecoa-saude-pesquisa-anonima-${fileStamp()}.csv`, "text/csv", csv);
});

// 📥 Logs de atividade (CSV)
app.get("/admin/exportar/logs", requireAuth, requireAdmin, (req, res) => {
  const rows = exportLogs(req.query.user_id ? Number(req.query.user_id) : null);
  const csv = toCsv([
    { label: "ID", key: "id" },
    { label: "Quando", get: r => brDateTime(r.created_at) },
    { label: "Usuário (ID)", key: "user_id" },
    { label: "E-mail", key: "email" },
    { label: "Ação", key: "action" },
    { label: "Detalhes", key: "details" },
    { label: "IP", key: "ip" }
  ], rows);
  logActivity(req.user.id, req.user.email, "admin_exportou", `logs (${rows.length} linhas)`, req);
  sendDownload(res, `ecoa-saude-logs-${fileStamp()}.csv`, "text/csv", csv);
});

// 📥 Tudo em um arquivo (JSON). Com ?completo=1 inclui o relatório completo de cada pesquisa.
app.get("/admin/exportar/tudo", requireAuth, requireAdmin, (req, res) => {
  const completo = req.query.completo === "1";
  const users = exportUsers();
  const history = exportHistory();
  const byUser = new Map(users.map(u => [u.id, []]));
  for (const h of history) {
    const item = {
      id: h.id,
      quando: h.created_at,
      tipo: h.type || null,
      veredito: h.verdict || null,
      resumo: h.summary || null,
      pesquisa: h.text
    };
    if (completo) {
      const full = getHistoryResult(h.user_id, h.id);
      if (full) item.relatorio = full;
    }
    if (!byUser.has(h.user_id)) byUser.set(h.user_id, []);
    byUser.get(h.user_id).push(item);
  }
  const data = {
    app: "Ecoa Saúde",
    exportado_em: new Date().toISOString(),
    exportado_por: req.user.email,
    totais: { usuarios: users.length, pesquisas: history.length },
    usuarios: users.map(u => ({
      id: u.id,
      nome: u.name,
      email: u.email,
      criado_em: u.created_at,
      verificacoes_no_mes: u.month_usage,
      verificacoes_no_total: u.total_usage,
      ultimo_login: u.ultimo_login || null,
      pesquisas: byUser.get(u.id) || []
    }))
  };
  logActivity(req.user.id, req.user.email, "admin_exportou", `tudo${completo ? " (com relatórios)" : ""}: ${users.length} usuários, ${history.length} pesquisas`, req);
  sendDownload(res, `ecoa-saude-tudo-${fileStamp()}.json`, "application/json", JSON.stringify(data, null, 2));
});

// 📥 Um usuário específico (JSON com pesquisas, relatórios e logs)
app.get("/admin/exportar/usuario/:id", requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const user = db.prepare("SELECT id, name, email, created_at FROM users WHERE id = ?").get(id);
  if (!user) return res.redirect("/admin?erro=" + encodeURIComponent("Usuário não encontrado."));
  const pesquisas = exportHistory(id).map(h => {
    const full = getHistoryResult(id, h.id);
    return {
      id: h.id,
      quando: h.created_at,
      tipo: h.type || null,
      veredito: h.verdict || null,
      resumo: h.summary || null,
      pesquisa: h.text,
      ...(full ? { relatorio: full } : {})
    };
  });
  const data = {
    app: "Ecoa Saúde",
    exportado_em: new Date().toISOString(),
    exportado_por: req.user.email,
    usuario: {
      id: user.id,
      nome: user.name,
      email: user.email,
      criado_em: user.created_at,
      verificacoes_no_mes: getUsage(id),
      verificacoes_no_total: getTotalUsage(id)
    },
    pesquisas,
    atividades: exportLogs(id)
  };
  logActivity(req.user.id, req.user.email, "admin_exportou", `usuário ${user.email} (${pesquisas.length} pesquisas)`, req);
  sendDownload(res, `ecoa-saude-usuario-${id}-${fileStamp()}.json`, "application/json", JSON.stringify(data, null, 2));
});

(async () => {
  await ensureTempDir();
  const llmInfo = CONFIG.OPENAI_API_KEY ? `OpenAI ${CONFIG.OPENAI_MODEL}` : `Ollama ${CONFIG.OLLAMA_MODEL} (local)`;
  app.listen(CONFIG.PORT, () => console.log(`🤖 Ecoa Saúde (IA Detection + Fact Check) em http://localhost:${CONFIG.PORT}\n🧠 LLM: ${llmInfo}`));
})();

// ╔══════════════════════════════════════════════════════════════════════╗
// ║  API MOBILE DO VERIFACTS                                                ║
// ║  Cole ESTE BLOCO INTEIRO dentro do seu app.js, logo ANTES da linha:    ║
// ║      app.listen(CONFIG.PORT, ...)                                       ║
// ║                                                                         ║
// ║  Ele reaproveita tudo que já existe (db, analyzeText, analyzeLink,      ║
// ║  analyzeImage, createUser, usageInfo, addHistory, getHistory, PLANS,   ║
// ║  isAdmin, upload, extractUrls...). Não exporta nem duplica nada.        ║
// ╚══════════════════════════════════════════════════════════════════════╝

// Parser JSON só para as rotas /api (as rotas web continuam usando form)
const apiJson = express.json({ limit: "12mb" });

// Tabela de tokens de API (separada das sessões web por cookie)
db.exec(`CREATE TABLE IF NOT EXISTS api_tokens (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  last_used TEXT
)`);

// 🔔 [NOVO] Tokens de push por usuário (Expo Push)
db.exec(`CREATE TABLE IF NOT EXISTS push_tokens (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  platform TEXT,
  created_at TEXT NOT NULL
)`);

// Envia mensagens pela Expo Push API (lotes de 100, como a API exige)
async function sendExpoPush(messages) {
  const results = { ok: 0, fail: 0, errors: [] };
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    try {
      const { data } = await axios.post(
        "https://exp.host/--/api/v2/push/send",
        chunk,
        { headers: { "Content-Type": "application/json" }, timeout: 15000 }
      );
      for (const t of (data?.data || [])) {
        if (t.status === "ok") results.ok++;
        else {
          results.fail++;
          results.errors.push(t.message || t.details?.error || "erro");
          // token inválido/desregistrado → remove do banco
          if (t.details?.error === "DeviceNotRegistered" && t.details?.expoPushToken) {
            try { db.prepare("DELETE FROM push_tokens WHERE token = ?").run(t.details.expoPushToken); } catch (_) {}
          }
        }
      }
    } catch (e) {
      results.fail += chunk.length;
      results.errors.push(e.message);
    }
  }
  return results;
}

function apiIssueToken(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO api_tokens (token, user_id, created_at) VALUES (?,?,?)")
    .run(token, userId, new Date().toISOString());
  return token;
}

function apiPublicUser(u) {
  return { id: u.id, email: u.email, isAdmin: isAdmin(u) };
}

// Middleware: autentica pelo header "Authorization: Bearer <token>"
function apiAuth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ message: "Não autenticado." });
  const row = db.prepare("SELECT user_id FROM api_tokens WHERE token = ?").get(token);
  if (!row) return res.status(401).json({ message: "Sessão expirada. Entre novamente." });
  const user = findUserById(row.user_id);
  if (!user) return res.status(401).json({ message: "Usuário não encontrado." });
  db.prepare("UPDATE api_tokens SET last_used = ? WHERE token = ?")
    .run(new Date().toISOString(), token);
  req.user = user;
  req.apiToken = token;
  next();
}

// Converte o resultado das funções analyze* pro formato do app.
// v1.1.0: sem confiança numérica (não calibrada) e sem rótulo de "IA" nas imagens;
// cada fonte traz o id usado nas citações e a relevância atribuída pelo modelo.
function apiMapResult(r) {
  const factChecks = [];
  for (const c of (r.factChecks || [])) {
    if (!c.id) continue; // só os itens que o modelo avaliou
    for (const rev of (c.reviews || [])) {
      factChecks.push({
        id: c.id, relevance: c.relevance || null,
        claimReviewed: c.text || "",
        publisher: rev.publisher || "",
        rating: rev.textualRating || "",
        title: rev.title || c.text || "",
        url: rev.url || "",
        reviewDate: rev.reviewDate || "",
      });
    }
  }
  const news = (r.recentNews || []).filter((n) => n.id).map((n) => ({
    id: n.id, relevance: n.relevance || null,
    title: n.title,
    source: n.source || n.sourceDomain || "",
    url: n.link,
    publishedAt: n.pubDate || "",
  }));
  const reasonsDetailed = (r.reasons || []).map((x) => typeof x === "string" ? { text: x, sources: [] } : x);
  const out = {
    status: r.status || "ok",
    verdict: r.verdict,          // provavelmente_falso | suspeito | nao_verificado | provavelmente_verdadeiro
    verdictLabel: VERDICT_LABELS[r.verdict] || r.verdict,
    confidence: null,            // removida na v1.1.0; ver "evidence"
    evidence: r.evidence || null,
    downgraded: !!r.downgraded,
    summary: r.summary,
    reply: r.reply,
    reasons: reasonsDetailed.map((x) => x.text),
    reasonsDetailed,
    claim: r.claimQuery,         // mantido por compatibilidade (é a consulta de busca)
    claimText: r.claimText || "",
    query: r.claimQuery,
    factChecks,
    news,
    meta: r.meta || null,
  };
  if (CONFIG.MEDIA_SCREENING_RESEARCH && r.mediaScreening) out.mediaScreening = r.mediaScreening;
  return out;
}

// ── AUTH ──────────────────────────────────────────────────────────────────
app.post("/api/auth/register", apiJson, rateLimit(5, 30 * 60000), (req, res) => {
  const email = String(req.body?.email || "").trim();
  const password = String(req.body?.password || "");
  if (!email || password.length < 6)
    return res.status(400).json({ message: "E-mail válido e senha (mín. 6) obrigatórios." });
  if (req.body?.acceptPrivacy !== true)
    return res.status(400).json({ message: "É preciso aceitar o Aviso de Privacidade (acceptPrivacy: true).", code: "consent_required", privacyUrl: `${CONFIG.APP_URL}/privacidade` });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email))
    return res.status(400).json({ message: "E-mail inválido." });
  if (findUserByEmail(email))
    return res.status(409).json({ message: "E-mail já cadastrado. Faça login." });

  const name = email.split("@")[0];
  const id = createUser({ name, email, password, consent: true, researchConsent: req.body?.acceptResearch === true });
  const user = findUserById(id);
  const token = apiIssueToken(id);
  logActivity(id, email, "registro", "app mobile", req);
  res.json({ token, user: apiPublicUser(user) });
});

app.post("/api/auth/login", apiJson, rateLimit(8, 15 * 60000), (req, res) => {
  const email = String(req.body?.email || "").trim();
  const password = String(req.body?.password || "");
  const user = findUserByEmail(email);
  if (!user || !bcrypt.compareSync(password, user.password_hash))
    return res.status(401).json({ message: "E-mail ou senha incorretos." });
  const token = apiIssueToken(user.id);
  logActivity(user.id, user.email, "login", "app mobile", req);
  res.json({ token, user: apiPublicUser(user) });
});

// v1.1.0: aceite do aviso de privacidade por contas antigas (app)
app.post("/api/account/consent", apiAuth, apiJson, (req, res) => {
  if (req.body?.acceptPrivacy !== true) return res.status(400).json({ message: "Envie acceptPrivacy: true.", code: "consent_required" });
  recordConsent(req.user.id, req.body?.acceptResearch === true);
  res.json({ ok: true, version: CONFIG.PRIVACY_VERSION });
});
function apiRequireConsent(req, res) {
  if (req.user && !req.user.consent_at) {
    res.status(403).json({ message: "Aceite o Aviso de Privacidade para continuar.", code: "consent_required", privacyUrl: `${CONFIG.APP_URL}/privacidade` });
    return false;
  }
  return true;
}

app.get("/api/me", apiAuth, (req, res) => {
  const info = usageInfo(req.user);
  res.json({
    user: apiPublicUser(req.user),
    usage: { used: info.used, total: info.total, limit: null },
  });
});

// ── VERIFICAÇÃO ─────────────────────────────────────────────────────────────
app.post("/api/verify", apiAuth, apiJson, async (req, res) => {
  if (!apiRequireConsent(req, res)) return;
  const content = String(req.body?.content || "").trim().slice(0, 2000);
  if (!content) return res.status(400).json({ message: "Envie um texto ou link." });
  const t0 = Date.now();
  const urls = extractUrls(content);
  const kind = urls.length > 0 ? "LINK" : "TEXTO";
  try {
    const result = urls.length > 0 ? await analyzeLink(urls[0]) : await analyzeText(content, { confirmed: req.body?.confirm === true });
    if (result.status === "needs_clarification") {
      logCheckEvent({ userId: req.user.id, channel: "api", inputType: "texto", status: "needs_clarification", result, durationMs: Date.now() - t0 });
      return res.json({ status: "needs_clarification", claimText: result.claimText, clarification: result.clarification,
        hint: "Para verificar essa alegação, envie de novo com confirm: true (ou reescreva a mensagem).", meta: result.meta });
    }
    incrementUsage(req.user.id);
    const h = addHistory(req.user.id, content, kind,
      { verdict: result.verdict, summary: result.summary, resultJson: serializeResultForHistory(result) });
    logActivity(req.user.id, req.user.email, "verificacao", kind, req);
    logCheckEvent({ userId: req.user.id, channel: "api", status: "ok", result, repeated: h.repeated });
    res.json(apiMapResult(result));
  } catch (e) {
    console.error("[api/verify]", e);
    logCheckEvent({ userId: req.user.id, channel: "api", inputType: kind.toLowerCase(), status: "error", durationMs: Date.now() - t0, errorStage: e.stage || "server" });
    res.status(e instanceof LlmError ? 503 : 500).json({ message: e instanceof LlmError ? e.message : "Falha na verificação.", stage: e.stage || "server" });
  }
});


// 🔔 [NOVO] Registrar token de push do aparelho
app.post("/api/push/register", apiAuth, apiJson, (req, res) => {
  const token = String(req.body?.token || "").trim();
  const platform = String(req.body?.platform || "").slice(0, 20);
  if (!token.startsWith("ExponentPushToken")) {
    return res.status(400).json({ message: "Token de push inválido." });
  }
  db.prepare(`INSERT INTO push_tokens (token, user_id, platform, created_at) VALUES (?,?,?,?)
    ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform`)
    .run(token, req.user.id, platform, new Date().toISOString());
  res.json({ ok: true });
});

// ── HISTÓRICO ───────────────────────────────────────────────────────────────
app.get("/api/history", apiAuth, (req, res) => {
  const rows = getHistory(req.user.id);
  res.json(rows.map((r) => ({
    id: String(r.id),
    query: r.text,
    verdict: r.verdict || null,
    summary: r.summary || (r.type ? `Tipo: ${r.type}` : ""),
    createdAt: r.created_at || new Date().toISOString(),
    firstCheckedAt: r.first_checked_at || r.created_at || null,
    repeatCount: r.repeat_count || 1,
    hasResult: !!r.verdict,
  })));
});

// 📜 [NOVO] Resultado completo de um item do histórico (reabrir no app)
app.get("/api/history/:id/result", apiAuth, async (req, res) => {
  const result = getHistoryResult(req.user.id, Number(req.params.id));
  if (!result) return res.status(404).json({ message: "Resultado não disponível para este item." });
  const mapped = apiMapResult(result);
  mapped.transcript = result.transcript || "";
  res.json(mapped);
});

app.delete("/api/history/:id", apiAuth, (req, res) => {
  delHistoryItem(req.user.id, Number(req.params.id));
  res.json({ ok: true });
});

app.delete("/api/history", apiAuth, (req, res) => {
  clearHistory(req.user.id);
  res.json({ ok: true });
});

// ══════════════════════════════════════════════════════════
// v1.1.0: AVALIAÇÃO (somente administradores). Não grava histórico nem conta uso;
// cada execução gera uma linha em check_events com channel = "eval".
// ══════════════════════════════════════════════════════════
async function runEvalVerify(user, body) {
  const content = String(body?.content || "").trim().slice(0, 2000);
  if (!content) return { httpStatus: 400, json: { message: "Envie content." } };
  const exclude = body?.blind ? { urls: Array.isArray(body.blindUrls) ? body.blindUrls : [], claim: String(body.blindClaim || ""), threshold: Number(body.blindThreshold || 0.5) } : null;
  const t0 = Date.now();
  try {
    const urls = extractUrls(content);
    const result = urls.length > 0 ? await analyzeLink(urls[0], { exclude }) : await analyzeText(content, { confirmed: body?.confirm !== false, exclude });
    logCheckEvent({ userId: user.id, channel: "eval", status: result.status || "ok", result, durationMs: Date.now() - t0 });
    const { heatmapBase64, frameBase64s, ...rest } = result;
    return { httpStatus: 200, json: { ...rest, mapped: result.status === "ok" ? apiMapResult(result) : null } };
  } catch (e) {
    logCheckEvent({ userId: user.id, channel: "eval", inputType: "texto", status: "error", durationMs: Date.now() - t0, errorStage: e.stage || "server" });
    return { httpStatus: e instanceof LlmError ? 503 : 500, json: { status: "error", message: e.message, stage: e.stage || "server", durationMs: Date.now() - t0 } };
  }
}
async function runEvalFactChecks(q) {
  if (!CONFIG.GOOGLE_FACTCHECK_API_KEY) return { httpStatus: 400, json: { message: "GOOGLE_FACTCHECK_API_KEY não configurada." } };
  const params = { key: CONFIG.GOOGLE_FACTCHECK_API_KEY, query: String(q.query || q.q || ""), languageCode: String(q.languageCode || "pt-BR"),
    pageSize: Math.min(Number(q.pageSize || 50), 100) };
  if (q.pageToken) params.pageToken = String(q.pageToken);
  if (q.maxAgeDays) params.maxAgeDays = Number(q.maxAgeDays);
  if (q.reviewPublisherSiteFilter) params.reviewPublisherSiteFilter = String(q.reviewPublisherSiteFilter);
  try {
    const { data } = await axios.get(CONFIG.FACTCHECK_API_URL, { params, timeout: 20000 });
    return { httpStatus: 200, json: data || {} };
  } catch (e) {
    return { httpStatus: 502, json: { message: e.response?.data?.error?.message || e.message } };
  }
}
app.post("/admin/eval/verify", requireAuth, requireAdmin, async (req, res) => {
  const r = await runEvalVerify(req.user, req.body);
  res.status(r.httpStatus).json(r.json);
});
app.get("/admin/eval/factchecks", requireAuth, requireAdmin, async (req, res) => {
  const r = await runEvalFactChecks(req.query);
  res.status(r.httpStatus).json(r.json);
});
function apiRequireAdmin(req, res) {
  if (!isAdmin(req.user)) { res.status(403).json({ message: "Somente administradores." }); return false; }
  return true;
}
app.post("/api/eval/verify", apiAuth, apiJson, async (req, res) => {
  if (!apiRequireAdmin(req, res)) return;
  const r = await runEvalVerify(req.user, req.body);
  res.status(r.httpStatus).json(r.json);
});
app.get("/api/eval/factchecks", apiAuth, async (req, res) => {
  if (!apiRequireAdmin(req, res)) return;
  const r = await runEvalFactChecks(req.query);
  res.status(r.httpStatus).json(r.json);
});

// Avaliação (somente administradores): conjunto de alegações, execução nas condições completa e cega, métricas e amostra para anotação
require("./lib/evaluation").mountEvaluation(app, { db, axios, CONFIG, requireAuth, requireAdmin, apiAuth, isAdmin, analyzeText, logCheckEvent,
  llmJson, newTrace, searchFactChecks, searchRecentNews });

console.log("📱 API mobile do Ecoa Saúde montada em /api/*");
// ╚═══════════════════ FIM DO BLOCO — cole antes do app.listen ════════════╝

// ===== Rotas de mídia da API (/api/verify/image e /api/verify/video): escore heurístico, indicadores, mapa de textura e frames =====

// Converte o breakdown das 22 técnicas num formato compacto pro app
function apiMapTechniques(t) {
  if (!t) return [];
  return Object.entries(t).map(([k, v]) => ({
    name: k.replace(/^\d+_/, "").replace(/_/g, " "),
    flagged: (v?.score || 0) > 0,          // ⚠️ IA
    value: v?.value != null ? String(v.value) : "",
    threshold: v?.threshold != null ? String(v.threshold) : "",
  }));
}

// Reduz um base64 de imagem para miniatura leve (payload menor no celular)
async function apiThumb(b64, width = 480) {
  try {
    const sharp = require("sharp");
    const buf = await sharp(Buffer.from(b64, "base64"))
      .resize({ width, withoutEnlargement: true })
      .jpeg({ quality: 70 })
      .toBuffer();
    return buf.toString("base64");
  } catch (_) {
    return b64; // se o sharp falhar, manda o original
  }
}

app.post("/api/verify/image", apiAuth, (req, res) => {
  upload.single("file")(req, res, async (err) => {
    if (err) return res.status(400).json({ message: err.message || "Erro no upload." });
    if (!req.file) return res.status(400).json({ message: "Nenhuma imagem enviada." });

    try {
      if (!apiRequireConsent(req, res)) return;
      const result = await analyzeImage(req.file.path, req.body?.caption || "");
      incrementUsage(req.user.id);
      const h = addHistory(req.user.id, req.file.originalname || "imagem", "MÍDIA",
        { verdict: result.verdict, summary: result.summary, resultJson: serializeResultForHistory(result) });
      logActivity(req.user.id, req.user.email, "verificacao", "MÍDIA (app)", req);
      logCheckEvent({ userId: req.user.id, channel: "api", status: "ok", result, repeated: h.repeated });

      const mapped = apiMapResult(result);
      // Mapa de textura local: apoio à inspeção visual; não indica como a imagem foi criada
      mapped.textureMap = result.heatmapBase64 ? await apiThumb(result.heatmapBase64, 720) : null;
      mapped.mediaNote = MEDIA_NOTE;
      res.json(mapped);
    } catch (e) {
      console.error("[api/verify/image]", e);
      logCheckEvent({ userId: req.user.id, channel: "api", inputType: "imagem", status: "error", errorStage: e.stage || "server" });
      res.status(e instanceof LlmError ? 503 : 500).json({ message: e instanceof LlmError ? e.message : "Falha ao analisar a imagem." });
    } finally {
      await cleanup(req.file.path);
    }
  });
});

app.post("/api/verify/video", apiAuth, (req, res) => {
  upload.single("file")(req, res, async (err) => {
    if (err) {
      const msg = err.code === "LIMIT_FILE_SIZE"
        ? "Vídeo muito grande. O máximo é 80MB."
        : (err.message || "Erro no upload.");
      return res.status(400).json({ message: msg });
    }
    if (!req.file) return res.status(400).json({ message: "Nenhum vídeo enviado." });
    if (!(req.file.mimetype || "").startsWith("video/")) {
      await cleanup(req.file.path);
      return res.status(400).json({ message: "Envie um arquivo de vídeo." });
    }

    try {
      if (!apiRequireConsent(req, res)) return;
      const result = await analyzeVideo(req.file.path, req.body?.caption || "");
      incrementUsage(req.user.id);
      const h = addHistory(req.user.id, req.file.originalname || "vídeo", "MÍDIA",
        { verdict: result.verdict, summary: result.summary, resultJson: serializeResultForHistory(result) });
      logActivity(req.user.id, req.user.email, "verificacao", "VÍDEO (app)", req);
      logCheckEvent({ userId: req.user.id, channel: "api", status: "ok", result, repeated: h.repeated });

      const mapped = apiMapResult(result);
      mapped.transcript = result.transcript || "";
      mapped.framesAnalyzed = result.framesAnalyzed || 0;
      mapped.mediaNote = MEDIA_NOTE_VIDEO;
      const b64s = Array.isArray(result.frameBase64s) ? result.frameBase64s : [];
      mapped.frames = [];
      for (let i = 0; i < b64s.length; i++) mapped.frames.push({ frame: i + 1, image: await apiThumb(b64s[i], 360) });
      if (CONFIG.MEDIA_SCREENING_RESEARCH && Array.isArray(result.frameAnalyses)) mapped.frameScreening = result.frameAnalyses;
      res.json(mapped);
    } catch (e) {
      console.error("[api/verify/video]", e);
      logCheckEvent({ userId: req.user.id, channel: "api", inputType: "video", status: "error", errorStage: e.stage || "server" });
      res.status(e instanceof LlmError ? 503 : 500).json({ message: e instanceof LlmError ? e.message : "Falha ao analisar o vídeo." });
    } finally {
      await cleanup(req.file.path);
    }
  });
});

// ╔══════════════════════════════════════════════════════════════════════╗
// ║  CONTA NO APP: PERFIL, SENHA E EXCLUSÃO                                 ║
// ║  Cole este bloco no app.js junto dos outros /api/* (antes do listen).   ║
// ║  Aditivo — não altera nenhuma rota existente.                           ║
// ╚══════════════════════════════════════════════════════════════════════╝

// Dados da conta (nome, e-mail, data de criação)
app.get("/api/account", apiAuth, (req, res) => {
  res.json({
    name: req.user.name || "",
    email: req.user.email,
    createdAt: req.user.created_at || null,
  });
});

// Atualizar nome (e-mail não pode ser alterado — é a identidade da conta)
app.post("/api/account/profile", apiAuth, apiJson, (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (name.length < 2 || name.length > 80) {
    return res.status(400).json({ message: "Nome deve ter entre 2 e 80 caracteres." });
  }
  db.prepare("UPDATE users SET name = ? WHERE id = ?").run(name, req.user.id);
  logActivity(req.user.id, req.user.email, "perfil_alterado", "app mobile", req);
  res.json({ ok: true, name });
});

// Alterar senha (exige a senha atual; derruba as outras sessões do app)
app.post("/api/account/password", apiAuth, apiJson, (req, res) => {
  const current = String(req.body?.current || "");
  const next = String(req.body?.next || "");
  const full = getUserWithHash(req.user.id);
  if (!full || !bcrypt.compareSync(current, full.password_hash)) {
    return res.status(401).json({ message: "Senha atual incorreta." });
  }
  if (next.length < 6) {
    return res.status(400).json({ message: "A nova senha deve ter no mínimo 6 caracteres." });
  }
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
    .run(bcrypt.hashSync(next, 10), req.user.id);
  // invalida os outros tokens do app (mantém só a sessão atual)
  db.prepare("DELETE FROM api_tokens WHERE user_id = ? AND token != ?")
    .run(req.user.id, req.apiToken || "");
  logActivity(req.user.id, req.user.email, "senha_alterada", "app mobile", req);
  res.json({ ok: true });
});

// Excluir conta (exige senha; mantém apenas o hash antifraude do trial,
// conforme a Política de Privacidade)
app.post("/api/account/delete", apiAuth, apiJson, (req, res) => {
  const password = String(req.body?.password || "");
  const full = getUserWithHash(req.user.id);
  if (!full || !bcrypt.compareSync(password, full.password_hash)) {
    return res.status(401).json({ message: "Senha incorreta." });
  }
  const uid = req.user.id;
  const email = req.user.email;
  db.prepare("DELETE FROM push_tokens WHERE user_id = ?").run(uid);
  db.prepare("DELETE FROM api_tokens WHERE user_id = ?").run(uid);
  deleteUser(uid); // apaga uso + histórico + usuário
  logActivity(uid, email, "conta_excluida", "app mobile", req);
  res.json({ ok: true });
});

console.log("👤 Rotas de conta do app montadas em /api/account/*");