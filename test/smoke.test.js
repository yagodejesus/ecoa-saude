// Smoke and behaviour tests for Ecoa Saúde (v1.1.0).
// Starts the server against simulated services (language model, Google Fact
// Check Tools API and Google News RSS). No API keys or network access are
// needed. Run with: npm test
"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const sharp = require("sharp");
const Database = require("better-sqlite3");

const ROOT = path.join(__dirname, "..");
const VERDICTS = ["provavelmente_falso", "suspeito", "nao_verificado", "provavelmente_verdadeiro"];
const CLAIM = "Chá de alho com limão cura a gripe em um dia?";
const FC_URL = "https://example.org/checagem/cha-de-alho";

let mock, server, base, tmp, logs = "";
let userToken = null, adminToken = null;

// ---------------------------------------------------------------- simulated services
function llmAnswer(prompt) {
  // Live-services check
  if (prompt.includes('{"ok": true')) return { ok: true, idioma: "pt-BR" };
  // Claim extraction
  if (prompt.includes('"ambiguous"') && prompt.includes("Conteúdo:")) {
    const content = prompt.split("Conteúdo:").pop().trim();
    if (/^vacina$/i.test(content)) {
      return { claim: "A vacina da gripe pode causar gripe.", query: "vacina gripe causa gripe", is_dynamic: false,
        ambiguous: true, clarification: "Você quer saber se a vacina da gripe pode causar gripe?" };
    }
    // test markers travel in the claim, so that the next steps can see them
    const claim = /TESTE/.test(content) ? content : "Chá de alho com limão cura a gripe em um dia.";
    return { claim, query: "chá de alho gripe", is_dynamic: false, ambiguous: false, clarification: "" };
  }
  // Relevance of the retrieved items (ids and labels written loosely on purpose, to test the parser)
  if (prompt.includes("ALEGAÇÃO A VERIFICAR")) {
    if (prompt.includes("IRRELEVANTE-TESTE")) return { F1: "irrelevante", N1: "Irrelevante" };
    return { "[F1]": "Mesma alegação", N1: "relacionada" };
  }
  // Verdict
  if (prompt.includes("SEM-CITACAO-TESTE")) {
    return { verdict: "provavelmente_falso", summary: "Resumo simulado.",
      reasons: [{ text: "Motivo sem fonte indicada.", sources: [] }], reply: "Conclusão simulada." };
  }
  const hasF1 = prompt.includes("[F1]");
  return {
    verdict: hasF1 ? "provavelmente_falso" : "nao_verificado",
    summary: "Resposta simulada para o teste.",
    reasons: hasF1
      ? [{ text: "A Agência Exemplo classificou a alegação como falsa em 02/11/2026 (fonte simulada).", sources: ["F1", "X9"] },
         { text: "O Jornal Exemplo publicou em 02/11/2026 o que é mito sobre a gripe (fonte simulada).", sources: ["[N1]"] }]
      : [{ text: "As notícias encontradas não confirmam nem negam a alegação.", sources: ["N1"] }],
    reply: "Conclusão simulada para o teste."
  };
}

function startMockServices() {
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");

    // Ollama chat endpoint
    if (req.method === "POST" && url.pathname === "/api/chat") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const payload = JSON.parse(body);
        const prompt = payload.messages.map((m) => m.content).join("\n");
        if (prompt.includes("FALHA-TESTE")) { res.statusCode = 500; return res.end('{"error":"falha simulada"}'); }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ message: { role: "assistant", content: JSON.stringify(llmAnswer(prompt)) },
          done: true, prompt_eval_count: 900, eval_count: 250 }));
      });
      return;
    }

    // Google Fact Check Tools API (claims:search)
    if (url.pathname === "/factcheck" && url.searchParams.get("pageSize") === "50") {
      // pages requested by the evaluation harness when it builds a claim set
      const rv = (publisher, site, rating, slug) => [{ publisher: { name: publisher }, textualRating: rating,
        url: `https://${site}/checagem/${slug}`, reviewDate: "2026-10-01T00:00:00Z", title: `Checagem ${slug}` }];
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ claims: [
        { text: "Chá de alho com limão cura a gripe em um dia", claimReview: rv("Aos Fatos", "www.aosfatos.org", "Falso", "cha-alho") },
        { text: "Vacina da gripe deixa idosos doentes por um mês", claimReview: rv("Lupa", "lupa.uol.com.br", "Exagerado", "vacina-idosos") },
        { text: "Vacina contra a gripe é oferecida de graça no SUS para idosos", claimReview: rv("g1", "g1.globo.com", "#FATO", "vacina-sus") },
        { text: "Candidato promete reduzir impostos sobre gasolina", claimReview: rv("Aos Fatos", "www.aosfatos.org", "Falso", "impostos") },
        { text: "Beber água gelada depois do almoço causa câncer", claimReview: rv("Boatos.org", "www.boatos.org", "Sátira", "agua-gelada") },
        { text: "Remédio para gripe vendido na farmácia cura a covid", claimReview: rv("Agência Exemplo", "example.org", "Falso", "fora-da-lista") },
      ] }));
      return;
    }
    if (url.pathname === "/factcheck") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        claims: [{
          text: "Chá de alho com limão cura a gripe",
          claimant: "Mensagem em rede social",
          claimDate: "2026-11-01T00:00:00Z",
          claimReview: [{
            publisher: { name: "Agência Exemplo" },
            title: "É falso que chá de alho cure a gripe",
            textualRating: "Falso",
            url: FC_URL,
            reviewDate: "2026-11-02T00:00:00Z"
          }]
        }]
      }));
      return;
    }

    // Google News RSS search
    if (url.pathname === "/rss") {
      res.setHeader("Content-Type", "application/rss+xml; charset=utf-8");
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<item>
  <title>Médicos explicam o que é mito sobre a gripe</title>
  <link>https://example.org/noticias/gripe-mitos</link>
  <pubDate>Mon, 02 Nov 2026 12:00:00 GMT</pubDate>
  <source url="https://example.org">Jornal Exemplo</source>
</item>
</channel></rss>`);
      return;
    }

    res.statusCode = 404;
    res.end();
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv)));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url + "/health");
      if (r.ok) return;
    } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("The server did not start.\n" + logs);
}

async function api(method, route, body, { token = userToken, isForm = false } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body && !isForm) headers["Content-Type"] = "application/json";
  const r = await fetch(base + route, { method, headers, body: body ? (isForm ? body : JSON.stringify(body)) : undefined });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: r.status, json, text };
}

// ---------------------------------------------------------------- setup
before(async () => {
  mock = await startMockServices();
  const mockUrl = `http://127.0.0.1:${mock.address().port}`;
  const port = await freePort();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ecoa-saude-test-"));
  base = `http://127.0.0.1:${port}`;

  // Variables set here take precedence over a local .env file.
  const env = {
    ...process.env,
    PORT: String(port),
    NODE_ENV: "test",
    APP_URL: base,
    SESSION_SECRET: "test-secret",
    DB_PATH: path.join(tmp, "test.db"),
    TEMP_DIR: path.join(tmp, "tmp"),
    OPENAI_API_KEY: "",
    OLLAMA_HOST: mockUrl,
    OLLAMA_MODEL: "simulated",
    GOOGLE_FACTCHECK_API_KEY: "test-key",
    FACTCHECK_API_URL: `${mockUrl}/factcheck`,
    NEWS_RSS_URL: `${mockUrl}/rss`,
    ADMIN_EMAILS: "admin@example.org",
    MEDIA_SCREENING_RESEARCH: "",
    SMTP_HOST: "",
    WHISPER_COMMAND: ""
  };
  server = spawn(process.execPath, ["app.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (d) => { logs += d; });
  server.stderr.on("data", (d) => { logs += d; });
  await waitForHealth(base);
});

after(() => {
  if (server) server.kill();
  if (mock) mock.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------- tests
test("health reports the version", async () => {
  const r = await api("GET", "/health", null, { token: null });
  assert.equal(r.status, 200);
  assert.equal(r.json.version, require("../package.json").version);
});

test("the privacy notice is public", async () => {
  const r = await api("GET", "/privacidade", null, { token: null });
  assert.equal(r.status, 200);
  assert.match(r.text, /Aviso de Privacidade/);
});

test("registration requires accepting the privacy notice", async () => {
  const r = await api("POST", "/api/auth/register", { email: "teste@example.org", password: "senha-de-teste" }, { token: null });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json.code, "consent_required");
});

test("creates accounts and receives API tokens", async () => {
  const u = await api("POST", "/api/auth/register", { email: "teste@example.org", password: "senha-de-teste", acceptPrivacy: true, acceptResearch: true }, { token: null });
  assert.equal(u.status, 200, u.text);
  userToken = u.json.token;
  const a = await api("POST", "/api/auth/register", { email: "admin@example.org", password: "senha-de-teste", acceptPrivacy: true }, { token: null });
  assert.equal(a.status, 200, a.text);
  adminToken = a.json.token;
  assert.ok(userToken && adminToken);
});

test("text check: verdict, evidence description, citations and relevance", async () => {
  const r = await api("POST", "/api/verify", { content: CLAIM });
  assert.equal(r.status, 200, r.text);
  const j = r.json;
  assert.equal(j.status, "ok");
  assert.ok(VERDICTS.includes(j.verdict));
  assert.equal(j.verdict, "provavelmente_falso");
  assert.equal(j.verdictLabel, "Provavelmente falso");
  assert.equal(j.confidence, null, "numeric confidence must not be returned");
  assert.equal(j.evidence.level, "checagem_da_alegacao");
  assert.equal(j.evidence.factChecksRelevant, 1);
  assert.ok(j.claimText.length > 0, "extracted claim missing");
  assert.deepEqual(j.reasonsDetailed[0].sources, ["F1"], "unknown source ids must be dropped");
  assert.equal(j.factChecks[0].id, "F1");
  assert.equal(j.factChecks[0].relevance, "mesma_alegacao");
  assert.equal(j.news[0].relevance, "relacionada");
  assert.equal(typeof j.meta.timings.totalMs, "number");
  assert.deepEqual(j.reasonsDetailed[1].sources, ["N1"], "source ids written as [N1] must be read");
  assert.equal(j.meta.llmCalls, 3, "extraction, relevance and verdict");
  assert.equal(j.meta.usage.promptTokens, 2700);
});

test("without relevant evidence no verdict is requested from the model", async () => {
  const r = await api("POST", "/api/verify", { content: "IRRELEVANTE-TESTE: chá de alho cura a gripe?" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.verdict, "nao_verificado");
  assert.equal(r.json.downgraded, false);
  assert.equal(r.json.evidence.level, "insuficiente");
  assert.equal(r.json.factChecks[0].relevance, "irrelevante");
  assert.equal(r.json.meta.llmCalls, 2, "extraction and relevance only");
});

test("a verdict that cites no relevant source becomes 'not verified'", async () => {
  const r = await api("POST", "/api/verify", { content: "SEM-CITACAO-TESTE: chá de alho cura a gripe?" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.verdict, "nao_verificado");
  assert.equal(r.json.downgraded, true);
  assert.equal(r.json.evidence.level, "checagem_da_alegacao");
});

test("an ambiguous message asks for confirmation before checking", async () => {
  const r = await api("POST", "/api/verify", { content: "vacina" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, "needs_clarification");
  assert.ok(r.json.claimText && r.json.clarification);
  const c = await api("POST", "/api/verify", { content: "vacina", confirm: true });
  assert.equal(c.status, 200, c.text);
  assert.equal(c.json.status, "ok");
});

test("a repeated question is counted in the history", async () => {
  const again = await api("POST", "/api/verify", { content: CLAIM });
  assert.equal(again.status, 200, again.text);
  const list = await api("GET", "/api/history");
  assert.equal(list.status, 200, list.text);
  const item = list.json.find((h) => h.query === CLAIM);
  assert.ok(item, "history item missing");
  assert.equal(item.repeatCount, 2);
  const full = await api("GET", `/api/history/${item.id}/result`);
  assert.equal(full.status, 200, full.text);
  assert.equal(full.json.verdict, "provavelmente_falso");
});

test("a language-model failure is reported as an error, not as a verdict", async () => {
  const r = await api("POST", "/api/verify", { content: "FALHA-TESTE chá de alho" });
  assert.equal(r.status, 503, r.text);
  assert.equal(r.json.stage, "extraction");
});

test("image check: no AI label or score, texture map and note instead", async () => {
  const width = 160, height = 120;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 255) / width;
      raw[i + 1] = (y * 255) / height;
      raw[i + 2] = ((x + y) * 7) % 256;
    }
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const form = new FormData();
  form.append("file", new Blob([png], { type: "image/png" }), "teste.png");
  form.append("caption", CLAIM);
  const r = await api("POST", "/api/verify/image", form, { isForm: true });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.aiDetection, undefined);
  assert.equal(r.json.techniques, undefined);
  assert.equal(r.json.mediaScreening, undefined);
  assert.equal(typeof r.json.textureMap, "string");
  assert.match(r.json.mediaNote, /não determina/);
  assert.ok(VERDICTS.includes(r.json.verdict));
});

test("evaluation endpoint: admins only, with blind retrieval", async () => {
  const denied = await api("POST", "/api/eval/verify", { content: CLAIM });
  assert.equal(denied.status, 403, denied.text);
  const r = await api("POST", "/api/eval/verify", { content: CLAIM, blind: true, blindUrls: [FC_URL] }, { token: adminToken });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.blindRemoved, 1);
  assert.equal(r.json.evidence.factChecks, 0);
  assert.equal(r.json.verdict, "nao_verificado");
});

test("evaluation harness: claim set, two conditions, metrics and annotation sample", async () => {
  const wait = async (route, done) => {
    for (let i = 0; i < 100; i++) {
      const r = await api("GET", route, null, { token: adminToken });
      if (done(r.json)) return r.json;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    throw new Error(`timeout waiting for ${route}`);
  };
  const denied = await api("POST", "/api/eval/dataset", { tag: "t1" });
  assert.equal(denied.status, 403, denied.text);
  let r = await api("POST", "/api/eval/dataset", { tag: "t1", perClass: 5, queries: ["gripe"], maxPages: 1 }, { token: adminToken });
  assert.equal(r.status, 202, r.text);
  const st = await wait("/api/eval/status/t1", (j) => j.dataset?.state !== "building");
  assert.equal(st.dataset.state, "ready", JSON.stringify(st.dataset));
  assert.equal(st.dataset.items, 3);
  assert.equal(st.dataset.info.dropped.notHealth, 1);
  assert.equal(st.dataset.info.dropped.unmappedRating, 1);
  assert.equal(st.dataset.info.dropped.notBrazilian, 1);

  r = await api("POST", "/api/eval/run", { tag: "t1", conditions: ["full", "blind"], concurrency: 2 }, { token: adminToken });
  assert.equal(r.status, 202, r.text);
  const fin = await wait("/api/eval/status/t1", (j) => j.job?.state === "finished");
  assert.equal(fin.job.done, 6);
  assert.equal(fin.job.failed, 0);

  r = await api("GET", "/api/eval/metrics/t1", null, { token: adminToken });
  assert.equal(r.status, 200, r.text);
  const { full, blind } = r.json.conditions;
  assert.equal(full.overall.n, 3);
  assert.equal(blind.overall.n, 3);
  assert.equal(full.overall.confusion.false.false, 1);          // garlic tea: relayed fact-check
  assert.equal(blind.overall.confusion.false.abstain, 1);       // same claim without its fact-check: not verified
  assert.ok(blind.retrieval.blindRemovedFactChecks >= 1);
  assert.equal(full.performance.promptTokens.mean, 2700);
  assert.equal(typeof full.performance.totalMs.median, "number");

  r = await api("POST", "/api/eval/dataset", { tag: "t2", fromTag: "t1" }, { token: adminToken });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.items, 3);

  // a held-out set leaves out the claims of the first one
  r = await api("POST", "/api/eval/dataset", { tag: "t3", perClass: 5, queries: ["gripe"], maxPages: 1, excludeTags: ["t1"] }, { token: adminToken });
  assert.equal(r.status, 202, r.text);
  const st3 = await wait("/api/eval/status/t3", (j) => j.dataset?.state !== "building");
  assert.equal(st3.dataset.items, 0);
  assert.equal(st3.dataset.info.dropped.excluded, 3);

  r = await api("GET", "/api/eval/annotation/t1?claims=4", null, { token: adminToken });
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.relevance.length > 0 && r.json.support.length > 0);
  assert.ok(r.json.relevance.every((x) => x.system_relevance === undefined), "annotation rows must hide the system's labels");
  assert.equal(r.json.key.length, r.json.relevance.length + r.json.support.length);
});

test("live-services check reports each service and one full check", async () => {
  const denied = await api("GET", "/api/eval/live-check");
  assert.equal(denied.status, 403, denied.text);
  const r = await api("GET", "/api/eval/live-check", null, { token: adminToken });
  assert.equal(r.status, 200, r.text);
  for (const name of ["llm", "factCheckApi", "newsRss", "endToEnd"]) assert.equal(r.json.services[name].ok, true, `${name}: ${JSON.stringify(r.json.services[name])}`);
  assert.equal(r.json.services.factCheckApi.results, 1);
  assert.equal(r.json.services.endToEnd.verdict, "provavelmente_falso");
  assert.equal(r.json.ok, true);
});

test("each check is logged without the message text", async () => {
  const db = new Database(path.join(tmp, "test.db"), { readonly: true, fileMustExist: true });
  const rows = db.prepare("SELECT * FROM check_events").all();
  db.close();
  assert.ok(rows.length >= 8, `only ${rows.length} events`);
  const statuses = new Set(rows.map((r) => r.status));
  for (const s of ["ok", "needs_clarification", "error"]) assert.ok(statuses.has(s), `missing status ${s}`);
  assert.ok(rows.some((r) => r.repeated === 1), "repetition not logged");
  assert.ok(rows.some((r) => r.channel === "eval"), "evaluation run not logged");
  const blob = JSON.stringify(rows);
  assert.ok(!blob.includes("alho") && !blob.includes("vacina"), "message text leaked into check_events");
});
