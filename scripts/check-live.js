#!/usr/bin/env node
// Live-services check (npm run check:live).
//
// Checks the real external services with the keys in .env: the language model (OpenAI or Ollama), the Google
// Fact Check Tools API, the Google News feed and one full check of a fixed claim. It starts a temporary server
// with an empty database and a temporary administrator account, so no data of an existing installation is used.
// To check a deployed server instead, set ECOA_URL and ECOA_TOKEN (API token of an administrator account).
//
// The report is printed and saved in eval/results/live-check-<date>.json. Keys are never printed.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const ROOT = path.join(__dirname, "..");

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const env = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return env;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
async function waitHealthy(base, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(base + "/health"); if (r.ok) return; } catch (_) { /* not up yet */ }
    await new Promise((ok) => setTimeout(ok, 300));
  }
  throw new Error("the temporary server did not start");
}

async function main() {
  let base = process.env.ECOA_URL, token = process.env.ECOA_TOKEN, child = null, tmp = null;
  if (!base || !token) {
    const fileEnv = readEnvFile(path.join(ROOT, ".env"));
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ecoa-live-"));
    const port = await freePort();
    const email = `check-${crypto.randomBytes(4).toString("hex")}@example.org`;
    const env = { ...process.env, ...fileEnv, PORT: String(port), DB_PATH: path.join(tmp, "live.db"), TEMP_DIR: path.join(tmp, "tmp"),
      ADMIN_EMAILS: email, NODE_ENV: "development", APP_URL: `http://127.0.0.1:${port}`, SMTP_HOST: "" };
    child = spawn(process.execPath, ["app.js"], { cwd: ROOT, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = ""; child.stderr.on("data", (d) => { stderr += d; });
    base = `http://127.0.0.1:${port}`;
    try { await waitHealthy(base); } catch (e) { console.error(stderr.slice(-2000)); throw e; }
    const password = crypto.randomBytes(12).toString("hex");
    const reg = await fetch(base + "/api/auth/register", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, name: "Verificação", acceptPrivacy: true }) });
    const j = await reg.json();
    if (!reg.ok || !j.token) throw new Error(`could not create the temporary account (${reg.status})`);
    token = j.token;
  }
  try {
    const r = await fetch(base.replace(/\/+$/, "") + "/api/eval/live-check", { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`live check failed: HTTP ${r.status} ${await r.text()}`);
    const report = await r.json();
    const dir = path.join(ROOT, "eval", "results");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `live-check-${report.checkedAt.replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log(`Ecoa Saúde ${report.appVersion} — ${report.llmProvider} (${report.model})`);
    for (const [name, s] of Object.entries(report.services)) {
      const extra = s.ok ? (s.results != null ? `${s.results} results` : s.verdict ? `verdict ${s.verdict}, evidence ${s.evidenceLevel}` : "") : s.error;
      console.log(`${s.ok ? "OK  " : "FAIL"} ${name.padEnd(13)} ${String(s.ms).padStart(6)} ms  ${extra}`);
    }
    console.log(`report: ${path.relative(ROOT, file)}`);
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    if (child) child.kill();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
