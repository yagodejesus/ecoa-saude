// Evaluation harness of Ecoa Saúde (administrators only). See eval/README.md.
//
// 1. Builds a set of Portuguese health claims already rated by Brazilian fact-checkers (ClaimReview records
//    returned by the Google Fact Check Tools API); the agencies' ratings are the reference labels.
// 2. Runs the checking pipeline on every claim in two conditions:
//    - "full":  the pipeline as deployed;
//    - "blind": the agency's review of the claim (and near-duplicate reviews and news that reproduce it) is
//               removed from the evidence, to simulate a rumour that no agency has checked yet.
// 3. Computes the metrics reported in the article and draws the sample for human annotation of evidence
//    relevance and of source support.
"use strict";

// ───────────────────────────────────────────────────────────── pure helpers

function norm(t) {
  return String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim();
}
function normUrl(u) {
  return String(u || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
}
function domainOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch (_) { return ""; }
}

// Ratings of Brazilian fact-checkers → reference label. Ratings that do not fit one of the three labels
// (satire, "too early to tell", "unsupported", "contradictory", "true, but"...) are left out of the set.
function goldFromRating(rating) {
  const r = norm(rating);
  if (!r) return null;
  if (/^(verdadeiro mas|verdade mas|ainda e cedo|de olho|satira|contextualizando|insustentavel|contraditorio|subestimado|sem evidencia|sem prova|inconclusiv|nao comprovado|indefinido)/.test(r)) return null;
  if (/^(falso|falsa|fake|e falso|boato|mentira|montagem|golpe|nao e verdade|errado|incorreto|false)\b/.test(r)) return "false";
  if (/(enganos|distorcid|exagerad|imprecis|fora de contexto|sem contexto|tirado de contexto|descontextualizad|nao e bem assim|parcialmente|meia verdade|misleading|missing context|out of context|partly false)/.test(r)) return "misleading";
  if (/^(verdadeiro|verdadeira|verdade|fato|e verdade|correto|comprovado|confirmado|true|correct)\b/.test(r)) return "true";
  return null;
}

// Brazilian fact-checking publishers (review URL domains) accepted in the set
const BR_FACTCHECK_DOMAINS = [
  "aosfatos.org", "lupa.uol.com.br", "lupa.news", "piaui.folha.uol.com.br", "projetocomprova.com.br",
  "estadao.com.br", "g1.globo.com", "uol.com.br", "boatos.org", "e-farsas.com", "checamos.afp.com",
  "apublica.org", "observatoriodaimprensa.com.br", "agenciabrasil.ebc.com.br", "reuters.com", "folha.uol.com.br",
];
function isBrazilianFactChecker(url) {
  const d = domainOf(url);
  if (d.endsWith("reuters.com") && !/\/(pt|brazil|brasil)\b|fact-check\/portugues/i.test(url)) return false;
  return BR_FACTCHECK_DOMAINS.some((p) => d === p || d.endsWith("." + p));
}

// The claim itself must be about health (the queries alone also return claims on other subjects)
const HEALTH_STEMS = /\b(vacin|imuniz|virus|covid|coronavirus|sars|gripe|influenza|h1n1|h3n2|dengue|zika|chikungunya|febre|sarampo|polio|paralisia infantil|hpv|hiv|aids|hepatite|tuberculose|mpox|variola|sifilis|malaria|doenc|saude|anvisa|hospita|medic|remedio|farmac|tratament|cura|curar|cancer|tumor|quimioterap|diabet|insulina|glicose|pressao alta|hipertens|colesterol|obesidade|emagrec|dieta|jejum|vitamina|suplement|infarto|avc|derrame|cardi|autis|gravid|gestante|amament|ivermectina|cloroquina|hidroxicloroquina|antibiotic|mascara|epidemi|pandemi|anticorpo|contamin|infecc|bacteria|sintoma|morte subita|obito|alergi|ozonio|dioxido de cloro|enfermeir|cirurgi|transplante|pfizer|astrazeneca|coronavac|butantan|fiocruz|moderna|janssen|vermifug|alzheimer|parkinson|depressao|ansiedade|suicid|droga|tabag|cigarro|alcool)/;
const HEALTH_WORDS = /\b(sus|oms|cha|chas|bebe|bebes|dna|rna|sangue|virus)\b/;
function isHealthClaim(text) {
  const t = norm(text);
  return HEALTH_STEMS.test(t) || HEALTH_WORDS.test(t);
}

// Health topic of a claim (for the analysis by category)
const TOPICS = [
  ["vaccines", /\b(vacin|imuniz|pfizer|astrazeneca|coronavac|moderna|janssen|dose de reforco)/],
  ["covid19", /\b(covid|coronavirus|sars cov|pandemi|lockdown|mascara|omicron|isolamento social)/],
  ["other_infectious", /\b(dengue|zika|chikungunya|febre amarela|sarampo|polio|hpv|hiv|aids|hepatite|tuberculose|mpox|variola|gripe|influenza|h1n1|h3n2|sifilis|malaria|virus|bacteria|infecc|epidemi|surto)/],
  ["treatments_cures", /\b(cura|curar|remedio|tratament|ivermectina|cloroquina|antibiotic|medicament|dioxido de cloro|ozonio|suplement|vitamina|caseir|cha|chas|receita|vermifug)/],
  ["chronic_diet", /\b(cancer|tumor|diabet|pressao|hipertens|colesterol|obesidade|emagrec|dieta|jejum|aliment|acucar|leite|infarto|avc|derrame|cardi|autis|alzheimer|parkinson|depressao|ansiedade)/],
  ["services_policy", /\b(sus|anvisa|ministerio|hospita|medicos|enfermeir|oms|governo|lei|plano de saude|posto)/],
];
function topicOf(text) {
  const t = norm(text);
  for (const [name, re] of TOPICS) if (re.test(t)) return name;
  return "other";
}

function seededRandom(seed) {
  let s = (Number(seed) || 1) >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
function shuffle(arr, rnd) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function quantile(xs, q) {
  const a = xs.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const pos = (a.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return a[lo] + (a[hi] - a[lo]) * (pos - lo);
}
function mean(xs) {
  const a = xs.filter((x) => typeof x === "number" && Number.isFinite(x));
  return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
}
// Wilson 95% interval for a proportion
function wilson(k, n) {
  if (!n) return [null, null];
  const z = 1.959964, p = k / n, d = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / d, h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
const r3 = (x) => (x == null ? null : Math.round(x * 1000) / 1000);

// ───────────────────────────────────────────────────────────── dataset

const DEFAULT_QUERIES = [
  "vacina", "vacinação", "covid", "gripe", "dengue", "zika", "chikungunya", "febre amarela", "sarampo", "poliomielite",
  "hpv", "hiv", "hepatite", "tuberculose", "mpox", "câncer", "diabetes", "pressão alta", "colesterol", "obesidade",
  "emagrecer", "jejum", "chá cura", "remédio caseiro", "cura", "ivermectina", "cloroquina", "antibiótico", "medicamento",
  "anvisa", "ministério da saúde", "sus", "autismo", "gravidez", "amamentação", "vitamina", "suplemento", "infarto",
  "avc", "dióxido de cloro", "máscara", "hospital",
];

// Builds candidate items from raw Fact Check API pages and draws a stratified sample (same number per label)
function selectClaims(rawPages, { perClass = 40, seed = 2026, minLen = 20, maxLen = 400, excludeUrls = [] } = {}) {
  const cands = [];
  const seenText = new Set(), seenUrl = new Set();
  const excluded = new Set(excludeUrls.map(normUrl));
  const dropped = { notBrazilian: 0, unmappedRating: 0, notHealth: 0, length: 0, duplicate: 0, excluded: 0 };
  for (const page of rawPages) {
    for (const c of page.claims || []) {
      const text = String(c.text || "").replace(/\s+/g, " ").trim();
      const reviews = c.claimReview || [];
      const rv = reviews.find((r) => r.url && isBrazilianFactChecker(r.url));
      if (!rv) { dropped.notBrazilian++; continue; }
      const gold = goldFromRating(rv.textualRating);
      if (!gold) { dropped.unmappedRating++; continue; }
      if (text.length < minLen || text.length > maxLen) { dropped.length++; continue; }
      if (!isHealthClaim(text)) { dropped.notHealth++; continue; }
      const k = norm(text), u = normUrl(rv.url);
      if (seenText.has(k) || seenUrl.has(u)) { dropped.duplicate++; continue; }
      if (excluded.has(u)) { dropped.excluded++; seenUrl.add(u); continue; }
      seenText.add(k); seenUrl.add(u);
      cands.push({
        claim: text, claimant: c.claimant || "", claimDate: c.claimDate || "",
        publisher: rv.publisher?.name || domainOf(rv.url), publisherSite: domainOf(rv.url), url: rv.url,
        reviewDate: rv.reviewDate || "", rating: rv.textualRating || "", gold, topic: topicOf(text), query: page.query,
      });
    }
  }
  const rnd = seededRandom(seed);
  const byGold = { false: [], misleading: [], true: [] };
  for (const c of cands) byGold[c.gold].push(c);
  const picked = [];
  for (const g of Object.keys(byGold)) picked.push(...shuffle(byGold[g], rnd).slice(0, perClass));
  const items = shuffle(picked, rnd).map((c, i) => ({ id: `C${String(i + 1).padStart(3, "0")}`, ...c }));
  const available = Object.fromEntries(Object.entries(byGold).map(([g, a]) => [g, a.length]));
  return { items, available, dropped, candidates: cands.length };
}

// ───────────────────────────────────────────────────────────── compact record of one run

function compactResult(result, item) {
  const goldUrl = normUrl(item.url);
  const fcs = Array.isArray(result.factChecks) ? result.factChecks : [];
  const news = Array.isArray(result.recentNews) ? result.recentNews : [];
  const goldRank = fcs.findIndex((fc) => (fc.reviews || []).some((r) => normUrl(r.url) === goldUrl));
  return {
    status: result.status || "ok",
    verdict: result.verdict || null,
    modelVerdict: result.modelOutput?.verdict || result.verdict || null,
    downgraded: !!result.downgraded,
    evidence: result.evidence || null,
    claimText: result.claimText || "",
    claimQuery: result.claimQuery || "",
    extractionAmbiguous: !!result.extractionAmbiguous,
    summary: result.summary || "",
    reply: result.reply || "",
    reasons: (result.reasons || []).map((x) => ({ text: x.text, sources: x.sources || [] })),
    factChecksRetrieved: fcs.length,
    goldRank, // position of the gold review among the retrieved fact-checks (-1: not retrieved)
    factChecks: fcs.slice(0, 8).map((fc) => ({
      id: fc.id || null, relevance: fc.relevance || null, text: String(fc.text || "").slice(0, 300), claimant: fc.claimant || "",
      reviews: (fc.reviews || []).slice(0, 2).map((r) => ({ publisher: r.publisher, rating: r.textualRating, date: r.reviewDate, url: r.url, title: String(r.title || "").slice(0, 200) })),
    })),
    newsRetrieved: news.length,
    news: news.slice(0, 12).map((n) => ({ id: n.id || null, relevance: n.relevance || null, title: String(n.title || "").slice(0, 220), source: n.source || n.sourceDomain || "", date: n.pubDate || "" })),
    blindRemoved: result.blindRemoved ?? null,
    blindRemovedNews: result.blindRemovedNews ?? null,
    meta: result.meta || null,
  };
}

// ───────────────────────────────────────────────────────────── metrics

const VERDICT_TO_LABEL = { provavelmente_falso: "false", suspeito: "misleading", provavelmente_verdadeiro: "true", nao_verificado: "abstain" };
const GOLD = ["false", "misleading", "true"];
const PRED = ["false", "misleading", "true", "abstain"];
const LEVELS = ["checagem_da_alegacao", "checagens_relacionadas", "noticias", "insuficiente"];

function emptyConfusion() {
  return Object.fromEntries(GOLD.map((g) => [g, Object.fromEntries(PRED.map((p) => [p, 0]))]));
}

function classify(rows) {
  const n = rows.length;
  const conf = emptyConfusion();
  for (const r of rows) conf[r.gold][r.pred]++;
  const correct = rows.filter((r) => r.pred === r.gold).length;
  const answered = rows.filter((r) => r.pred !== "abstain").length;
  const perClass = {};
  for (const g of GOLD) {
    const tp = conf[g][g];
    const predicted = GOLD.reduce((s, x) => s + conf[x][g], 0);
    const actual = PRED.reduce((s, p) => s + conf[g][p], 0);
    const precision = predicted ? tp / predicted : 0, recall = actual ? tp / actual : 0;
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
    perClass[g] = { n: actual, precision: r3(precision), recall: r3(recall), f1: r3(f1), abstained: conf[g].abstain };
  }
  const acc = n ? correct / n : null;
  const ci = wilson(correct, n);
  return {
    n, correct, answered,
    accuracy: r3(acc), accuracyCI95: ci.map(r3),
    coverage: r3(n ? answered / n : null),
    selectiveAccuracy: r3(answered ? correct / answered : null),
    selectiveAccuracyCI95: wilson(correct, answered).map(r3),
    macroF1: r3(mean(GOLD.filter((g) => perClass[g].n > 0).map((g) => perClass[g].f1))),
    perClass, confusion: conf,
  };
}

function computeMetrics(items, runs, { priceInPerM = 0.15, priceOutPerM = 0.6 } = {}) {
  const byId = new Map(items.map((it) => [it.id, it]));
  const out = { generatedAt: new Date().toISOString(), items: items.length, prices: { priceInPerM, priceOutPerM }, dataset: {}, conditions: {} };
  // dataset description
  const count = (f) => items.reduce((m, it) => { const k = f(it); m[k] = (m[k] || 0) + 1; return m; }, {});
  const years = items.map((it) => Number(String(it.reviewDate || it.claimDate).slice(0, 4))).filter(Boolean);
  out.dataset = { byGold: count((it) => it.gold), byTopic: count((it) => it.topic), byPublisher: count((it) => it.publisher),
    byRating: count((it) => `${it.gold}: ${norm(it.rating)}`), reviewYears: { min: Math.min(...years), median: quantile(years, 0.5), max: Math.max(...years) } };

  for (const cond of [...new Set(runs.map((r) => r.condition))]) {
    const rs = runs.filter((r) => r.condition === cond && byId.has(r.itemId));
    const ok = rs.filter((r) => r.status === "ok" && r.result?.verdict);
    const failed = rs.filter((r) => !(r.status === "ok" && r.result?.verdict));
    const rows = ok.map((r) => {
      const it = byId.get(r.itemId);
      return { id: r.itemId, gold: it.gold, topic: it.topic, pred: VERDICT_TO_LABEL[r.result.verdict] || "abstain",
        modelPred: VERDICT_TO_LABEL[r.result.modelVerdict] || "abstain", level: r.result.evidence?.level || "insuficiente", res: r.result, item: it };
    });
    const m = { runs: rs.length, failed: failed.length,
      failures: failed.reduce((acc, r) => { const k = r.result?.stage || r.result?.error || r.status || "unknown"; acc[k] = (acc[k] || 0) + 1; return acc; }, {}) };
    m.overall = classify(rows);
    // treating failures as abstentions (all items of the condition)
    m.overallWithFailures = classify([...rows, ...failed.filter((r) => byId.has(r.itemId)).map((r) => ({ gold: byId.get(r.itemId).gold, pred: "abstain" }))]);
    m.byTopic = Object.fromEntries([...new Set(rows.map((x) => x.topic))].sort().map((t) => {
      const c = classify(rows.filter((x) => x.topic === t));
      return [t, { n: c.n, accuracy: c.accuracy, coverage: c.coverage, selectiveAccuracy: c.selectiveAccuracy }];
    }));
    m.byEvidenceLevel = Object.fromEntries(LEVELS.map((lv) => {
      const sub = rows.filter((x) => x.level === lv);
      const c = classify(sub);
      return [lv, { n: sub.length, accuracy: c.accuracy, coverage: c.coverage, selectiveAccuracy: c.selectiveAccuracy,
        verdicts: sub.reduce((acc, x) => { acc[x.pred] = (acc[x.pred] || 0) + 1; return acc; }, {}) }];
    }));
    // guard and unsupported judgements
    const down = rows.filter((x) => x.res.downgraded);
    m.downgrades = { n: down.length, modelVerdictWasCorrect: down.filter((x) => x.modelPred === x.gold).length,
      byModelVerdict: down.reduce((acc, x) => { acc[x.modelPred] = (acc[x.modelPred] || 0) + 1; return acc; }, {}) };
    const negatives = rows.filter((x) => x.pred === "false" || x.pred === "misleading");
    m.negativeVerdicts = { n: negatives.length,
      byEvidenceLevel: negatives.reduce((acc, x) => { acc[x.level] = (acc[x.level] || 0) + 1; return acc; }, {}),
      onTrueClaims: negatives.filter((x) => x.gold === "true").length,
      withoutSameClaimEvidence: negatives.filter((x) => x.level !== "checagem_da_alegacao").length,
      withoutSameClaimEvidenceCorrect: negatives.filter((x) => x.level !== "checagem_da_alegacao" && x.pred === x.gold).length };
    m.insufficientEvidence = { n: rows.filter((x) => x.level === "insuficiente").length,
      nonAbstainingVerdicts: rows.filter((x) => x.level === "insuficiente" && x.pred !== "abstain").length };
    // retrieval
    const shownFc = rows.flatMap((x) => x.res.factChecks || []), shownNews = rows.flatMap((x) => x.res.news || []);
    const relShare = (arr) => { const lab = arr.filter((e) => e.relevance && e.relevance !== "nao_avaliada");
      return { items: arr.length, labelled: lab.length,
        sameClaim: lab.filter((e) => e.relevance === "mesma_alegacao").length,
        related: lab.filter((e) => e.relevance === "relacionada").length,
        irrelevant: lab.filter((e) => e.relevance === "irrelevante").length,
        irrelevantShare: r3(lab.length ? lab.filter((e) => e.relevance === "irrelevante").length / lab.length : null) }; };
    m.retrieval = {
      goldRetrieved: rows.filter((x) => x.res.goldRank >= 0).length,
      goldRetrievedShare: r3(rows.length ? rows.filter((x) => x.res.goldRank >= 0).length / rows.length : null),
      claimsWithAnyFactCheck: rows.filter((x) => x.res.factChecksRetrieved > 0).length,
      claimsWithSameClaimFactCheck: rows.filter((x) => (x.res.factChecks || []).some((f) => f.relevance === "mesma_alegacao")).length,
      claimsWithAnyNews: rows.filter((x) => x.res.newsRetrieved > 0).length,
      meanFactChecksRetrieved: r3(mean(rows.map((x) => x.res.factChecksRetrieved))),
      meanNewsRetrieved: r3(mean(rows.map((x) => x.res.newsRetrieved))),
      modelRelevance: { factChecks: relShare(shownFc), news: relShare(shownNews) },
      blindRemovedFactChecks: rows.reduce((s, x) => s + (x.res.blindRemoved || 0), 0),
      blindRemovedNews: rows.reduce((s, x) => s + (x.res.blindRemovedNews || 0), 0),
      extractionAmbiguous: rows.filter((x) => x.res.extractionAmbiguous).length,
    };
    // reasons and citations
    const reasons = rows.flatMap((x) => x.res.reasons || []);
    m.reasons = { n: reasons.length, withSources: reasons.filter((x) => x.sources.length).length,
      meanSourcesPerReason: r3(mean(reasons.map((x) => x.sources.length))) };
    // time, tokens, cost, source failures
    const metas = ok.map((r) => r.result.meta || {}).concat(failed.map((r) => r.result?.meta || {}));
    const t = (k) => metas.map((mm) => mm.timings?.[k]);
    const pIn = ok.map((r) => r.result.meta?.usage?.promptTokens), pOut = ok.map((r) => r.result.meta?.usage?.completionTokens);
    const costs = ok.map((r) => ((r.result.meta?.usage?.promptTokens || 0) * priceInPerM + (r.result.meta?.usage?.completionTokens || 0) * priceOutPerM) / 1e6);
    m.performance = {
      totalMs: { median: quantile(t("totalMs"), 0.5), p90: quantile(t("totalMs"), 0.9), max: quantile(t("totalMs"), 1) },
      retrievalMs: { median: quantile(t("retrievalMs"), 0.5), p90: quantile(t("retrievalMs"), 0.9) },
      extractionMs: { median: quantile(t("extractionMs"), 0.5), p90: quantile(t("extractionMs"), 0.9) },
      classificationMs: { median: quantile(t("classificationMs"), 0.5), p90: quantile(t("classificationMs"), 0.9) },
      promptTokens: { mean: r3(mean(pIn)), p90: quantile(pIn, 0.9) },
      completionTokens: { mean: r3(mean(pOut)), p90: quantile(pOut, 0.9) },
      costPerCheckUSD: { mean: mean(costs), p90: quantile(costs, 0.9) },
      costTotalUSD: costs.reduce((s, x) => s + x, 0),
      model: [...new Set(ok.map((r) => r.result.meta?.model).filter(Boolean))],
      sourceErrors: metas.reduce((acc, mm) => { for (const e of mm.sourceErrors || []) acc[e] = (acc[e] || 0) + 1; return acc; }, {}),
    };
    m.errors = rows.filter((x) => x.pred !== x.gold).map((x) => ({ id: x.id, gold: x.gold, pred: x.pred, modelPred: x.modelPred, level: x.level,
      topic: x.topic, rating: x.item.rating, publisher: x.item.publisher, claim: x.item.claim, summary: String(x.res.summary || "").slice(0, 400) }));
    out.conditions[cond] = m;
  }
  return out;
}

// ───────────────────────────────────────────────────────────── sample for human annotation

function describeFc(fc) {
  const rv = (fc.reviews || [])[0] || {};
  return `Checagem de ${rv.publisher || "agência"} (${String(rv.date || "").slice(0, 10) || "sem data"}) sobre a alegação: "${fc.text}" — classificação: ${rv.rating || "sem classificação"}`;
}
function describeNews(n) {
  return `Notícia de ${n.source || "veículo"} (${n.date || "sem data"}): "${n.title}"`;
}

// Draws claims (stratified by reference label, half from each condition) and, for each claim, up to
// `perClaim` evidence items (those the system used first, then the others) and every reason that cites a source.
function annotationSample(items, runs, { claims = 30, perClaim = 5, seed = 7 } = {}) {
  const byId = new Map(items.map((it) => [it.id, it]));
  const rnd = seededRandom(seed);
  const conds = ["full", "blind"].filter((c) => runs.some((r) => r.condition === c));
  const per = Math.ceil(claims / Math.max(conds.length, 1));
  const chosen = []; const used = new Set();
  for (const cond of conds) {
    const pool = runs.filter((r) => r.condition === cond && r.status === "ok" && r.result?.verdict && byId.has(r.itemId) && !used.has(r.itemId));
    const byGold = { false: [], misleading: [], true: [] };
    for (const r of shuffle(pool, rnd)) byGold[byId.get(r.itemId).gold].push(r);
    const take = []; let k = 0;
    while (take.length < per && Object.values(byGold).some((a) => a.length)) {
      const g = GOLD[k++ % 3]; const r = byGold[g].shift(); if (r && !used.has(r.itemId)) { take.push(r); used.add(r.itemId); }
    }
    chosen.push(...take);
  }
  const relevance = [], support = [], key = [];
  for (const r of chosen) {
    const it = byId.get(r.itemId); const res = r.result;
    const evid = [...(res.factChecks || []).map((f) => ({ ...f, kind: "F", text_: describeFc(f) })), ...(res.news || []).map((n) => ({ ...n, kind: "N", text_: describeNews(n) }))];
    const cited = new Set((res.reasons || []).flatMap((x) => x.sources));
    const ordered = [...shuffle(evid.filter((e) => cited.has(e.id)), rnd), ...shuffle(evid.filter((e) => !cited.has(e.id) && e.relevance !== "irrelevante"), rnd), ...shuffle(evid.filter((e) => !cited.has(e.id) && e.relevance === "irrelevante"), rnd)];
    // balance: at most perClaim items, keeping at least one item the system labelled irrelevant when there is one
    let pick = ordered.slice(0, perClaim);
    const irr = ordered.find((e) => e.relevance === "irrelevante");
    if (irr && !pick.includes(irr)) pick = [...pick.slice(0, perClaim - 1), irr];
    for (const e of pick) {
      const rowId = `R-${r.itemId}-${r.condition[0]}-${e.id}`;
      relevance.push({ row_id: rowId, claim_id: r.itemId, claim: it.claim, evidence_id: e.id, evidence: e.text_ });
      key.push({ row_id: rowId, condition: r.condition, system_relevance: e.relevance || "", cited: cited.has(e.id) ? 1 : 0 });
    }
    (res.reasons || []).forEach((x, i) => {
      if (!x.sources.length) return;
      const src = x.sources.map((id) => { const e = evid.find((v) => v.id === id); return e ? `[${id}] ${e.text_}` : `[${id}]`; }).join("\n");
      const rowId = `S-${r.itemId}-${r.condition[0]}-${i + 1}`;
      support.push({ row_id: rowId, claim_id: r.itemId, claim: it.claim, system_verdict: res.verdict, reason: x.text, cited_sources: src });
      key.push({ row_id: rowId, condition: r.condition, system_relevance: "", cited: x.sources.length });
    });
  }
  return { claims: chosen.map((r) => ({ id: r.itemId, condition: r.condition })), relevance, support, key };
}

// Cohen's kappa for two lists of labels (same length; empty labels are skipped)
function cohenKappa(a, b) {
  const pairs = a.map((x, i) => [String(x || "").trim(), String(b[i] || "").trim()]).filter(([x, y]) => x && y);
  const n = pairs.length;
  if (!n) return { n: 0, kappa: null, agreement: null };
  const cats = [...new Set(pairs.flat())];
  const po = pairs.filter(([x, y]) => x === y).length / n;
  const pe = cats.reduce((s, c) => s + (pairs.filter(([x]) => x === c).length / n) * (pairs.filter(([, y]) => y === c).length / n), 0);
  return { n, agreement: r3(po), kappa: r3(pe === 1 ? 1 : (po - pe) / (1 - pe)) };
}

// ───────────────────────────────────────────────────────────── server routes

function mountEvaluation(app, deps) {
  const { db, axios, CONFIG, requireAuth, requireAdmin, apiAuth, isAdmin, analyzeText, logCheckEvent,
    llmJson, newTrace, searchFactChecks, searchRecentNews } = deps;

  db.exec(`
    CREATE TABLE IF NOT EXISTS eval_datasets (tag TEXT PRIMARY KEY, created_at TEXT NOT NULL, params_json TEXT, items_json TEXT, info_json TEXT, state TEXT, error TEXT);
    CREATE TABLE IF NOT EXISTS eval_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL, item_id TEXT NOT NULL, condition TEXT NOT NULL,
      created_at TEXT NOT NULL, status TEXT NOT NULL, result_json TEXT, UNIQUE(tag, item_id, condition));
    CREATE TABLE IF NOT EXISTS eval_jobs (tag TEXT PRIMARY KEY, state TEXT, total INTEGER, done INTEGER, failed INTEGER, started_at TEXT, finished_at TEXT, last_error TEXT);
  `);
  // a job interrupted by a restart is shown as interrupted (POST /run again resumes it)
  db.prepare("UPDATE eval_jobs SET state='interrupted' WHERE state='running'").run();
  db.prepare("UPDATE eval_datasets SET state='interrupted' WHERE state='building'").run();

  const getDataset = (tag) => {
    const row = db.prepare("SELECT * FROM eval_datasets WHERE tag = ?").get(tag);
    if (!row) return null;
    return { tag: row.tag, createdAt: row.created_at, state: row.state, error: row.error, params: JSON.parse(row.params_json || "{}"),
      info: JSON.parse(row.info_json || "{}"), items: JSON.parse(row.items_json || "[]") };
  };
  const getRuns = (tag) => db.prepare("SELECT item_id, condition, status, created_at, result_json FROM eval_runs WHERE tag = ? ORDER BY id").all(tag)
    .map((r) => ({ itemId: r.item_id, condition: r.condition, status: r.status, createdAt: r.created_at, result: JSON.parse(r.result_json || "null") }));
  const getJob = (tag) => db.prepare("SELECT * FROM eval_jobs WHERE tag = ?").get(tag) || null;
  const validTag = (t) => /^[a-zA-Z0-9_.-]{1,40}$/.test(String(t || ""));

  async function buildDataset(tag, params) {
    const queries = Array.isArray(params.queries) && params.queries.length ? params.queries.map(String) : DEFAULT_QUERIES;
    const maxPages = Math.min(Number(params.maxPages || 3), 5), pageSize = Math.min(Number(params.pageSize || 50), 100);
    const raw = [];
    try {
      for (const q of queries) {
        let token = null;
        for (let p = 0; p < maxPages; p++) {
          const qp = { key: CONFIG.GOOGLE_FACTCHECK_API_KEY, query: q, languageCode: "pt-BR", pageSize };
          if (token) qp.pageToken = token;
          const { data } = await axios.get(CONFIG.FACTCHECK_API_URL, { params: qp, timeout: 20000 });
          raw.push({ query: q, claims: data.claims || [] });
          token = data.nextPageToken;
          if (!token) break;
        }
      }
      // claims of other sets (for example a development set) can be left out, to draw a held-out set
      const excludeUrls = (Array.isArray(params.excludeTags) ? params.excludeTags : []).flatMap((t) => (getDataset(String(t))?.items || []).map((it) => it.url));
      const sel = selectClaims(raw, { perClass: Number(params.perClass || 40), seed: Number(params.seed || 2026), excludeUrls });
      const info = { queries: queries.length, pages: raw.length, rawClaims: raw.reduce((s, p) => s + p.claims.length, 0),
        candidates: sel.candidates, available: sel.available, dropped: sel.dropped, selected: sel.items.length };
      db.prepare("UPDATE eval_datasets SET items_json = ?, info_json = ?, state = 'ready', error = NULL WHERE tag = ?").run(JSON.stringify(sel.items), JSON.stringify(info), tag);
    } catch (e) {
      db.prepare("UPDATE eval_datasets SET state = 'error', error = ? WHERE tag = ?").run(String(e.response?.data?.error?.message || e.message).slice(0, 500), tag);
    }
  }

  const running = new Set();
  async function runJob(tag, conditions, concurrency, userId) {
    if (running.has(tag)) return;
    running.add(tag);
    try {
      const ds = getDataset(tag);
      const done = new Set(db.prepare("SELECT item_id || '|' || condition AS k FROM eval_runs WHERE tag = ? AND status = 'ok'").all(tag).map((r) => r.k));
      const todo = [];
      for (const cond of conditions) for (const it of ds.items) if (!done.has(`${it.id}|${cond}`)) todo.push([it, cond]);
      const total = ds.items.length * conditions.length;
      db.prepare(`INSERT INTO eval_jobs (tag, state, total, done, failed, started_at, finished_at, last_error) VALUES (?, 'running', ?, ?, 0, ?, NULL, NULL)
        ON CONFLICT(tag) DO UPDATE SET state='running', total=excluded.total, done=excluded.done, failed=0, started_at=excluded.started_at, finished_at=NULL, last_error=NULL`)
        .run(tag, total, total - todo.length, new Date().toISOString());
      const save = db.prepare(`INSERT INTO eval_runs (tag, item_id, condition, created_at, status, result_json) VALUES (?,?,?,?,?,?)
        ON CONFLICT(tag, item_id, condition) DO UPDATE SET created_at=excluded.created_at, status=excluded.status, result_json=excluded.result_json`);
      const worker = async () => {
        while (todo.length) {
          const [it, cond] = todo.shift();
          const exclude = cond === "blind" ? { urls: [it.url], claim: it.claim, threshold: 0.5 } : null;
          const t0 = Date.now();
          try {
            const result = await analyzeText(it.claim, { confirmed: true, exclude });
            logCheckEvent({ userId, channel: "eval", inputType: "texto", status: "ok", result, durationMs: Date.now() - t0 });
            save.run(tag, it.id, cond, new Date().toISOString(), "ok", JSON.stringify(compactResult(result, it)));
            db.prepare("UPDATE eval_jobs SET done = done + 1 WHERE tag = ?").run(tag);
          } catch (e) {
            logCheckEvent({ userId, channel: "eval", inputType: "texto", status: "error", durationMs: Date.now() - t0, errorStage: e.stage || "server" });
            save.run(tag, it.id, cond, new Date().toISOString(), "error", JSON.stringify({ error: String(e.message).slice(0, 300), stage: e.stage || "server", durationMs: Date.now() - t0 }));
            db.prepare("UPDATE eval_jobs SET done = done + 1, failed = failed + 1, last_error = ? WHERE tag = ?").run(String(e.message).slice(0, 300), tag);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, 4)) }, worker));
      db.prepare("UPDATE eval_jobs SET state='finished', finished_at=? WHERE tag = ?").run(new Date().toISOString(), tag);
    } catch (e) {
      db.prepare("UPDATE eval_jobs SET state='error', last_error=? WHERE tag = ?").run(String(e.message).slice(0, 300), tag);
    } finally { running.delete(tag); }
  }

  // Live-services check: each external service on its own, then one full check of a fixed claim.
  // Run it after a deployment or when results look wrong (`npm run check:live` starts a local server and calls it).
  const LIVE_CLAIM = "Chá de alho com limão cura a gripe?";
  async function liveCheck(userId) {
    const out = { checkedAt: new Date().toISOString(), appVersion: CONFIG.APP_VERSION,
      llmProvider: CONFIG.OPENAI_API_KEY ? "openai" : "ollama", model: CONFIG.OPENAI_API_KEY ? CONFIG.OPENAI_MODEL : CONFIG.OLLAMA_MODEL, services: {} };
    const timed = async (name, fn) => {
      const t = Date.now();
      try { out.services[name] = { ok: true, ...(await fn()), ms: Date.now() - t }; }
      catch (e) { out.services[name] = { ok: false, error: String(e.message).slice(0, 200), ms: Date.now() - t }; }
    };
    await timed("llm", async () => {
      const tr = newTrace();
      const j = await llmJson({ prompt: 'Responda apenas com o JSON {"ok": true, "idioma": "pt-BR"}.' }, tr, "llm");
      if (!j || j.ok !== true) throw new Error("resposta inesperada do modelo");
      return { model: tr.model, promptTokens: tr.usage.promptTokens, completionTokens: tr.usage.completionTokens };
    });
    await timed("factCheckApi", async () => {
      if (!CONFIG.GOOGLE_FACTCHECK_API_KEY) throw new Error("GOOGLE_FACTCHECK_API_KEY não configurada");
      const tr = newTrace();
      const r = await searchFactChecks("chá de alho gripe", tr);
      if (tr.sourceErrors.length) throw new Error("a API respondeu com erro");
      return { results: r.length };
    });
    await timed("newsRss", async () => {
      const tr = newTrace();
      const r = await searchRecentNews("vacina gripe", tr);
      if (tr.sourceErrors.length) throw new Error("o feed respondeu com erro");
      return { results: r.length };
    });
    await timed("endToEnd", async () => {
      const t0 = Date.now();
      const r = await analyzeText(LIVE_CLAIM, { confirmed: true });
      logCheckEvent({ userId, channel: "eval", inputType: "texto", status: "ok", result: r, durationMs: Date.now() - t0 });
      return { claim: LIVE_CLAIM, verdict: r.verdict, evidenceLevel: r.evidence?.level, factChecks: r.evidence?.factChecks, news: r.evidence?.news,
        downgraded: r.downgraded, timings: r.meta?.timings, usage: r.meta?.usage, sourceErrors: r.meta?.sourceErrors };
    });
    out.ok = Object.values(out.services).every((x) => x.ok) && !(out.services.endToEnd.sourceErrors || []).length;
    return out;
  }

  const prices = () => ({ priceInPerM: Number(process.env.EVAL_PRICE_IN_PER_M || 0.15), priceOutPerM: Number(process.env.EVAL_PRICE_OUT_PER_M || 0.6) });

  // Handlers shared by the web routes (admin session) and the API routes (admin token)
  const handlers = {
    createDataset(req) {
      const tag = String(req.body?.tag || "");
      if (!validTag(tag)) return [400, { message: "tag inválida (use letras, números, ponto, hífen ou sublinhado)." }];
      if (!CONFIG.GOOGLE_FACTCHECK_API_KEY) return [400, { message: "GOOGLE_FACTCHECK_API_KEY não configurada." }];
      const ex = getDataset(tag);
      if (ex && ex.state !== "error" && ex.state !== "interrupted") return [409, { message: "Já existe um conjunto com esta tag.", state: ex.state }];
      // reuse the claims of another set (to run the same claims with a new version of the pipeline)
      if (req.body?.fromTag) {
        const src = getDataset(String(req.body.fromTag));
        if (!src || src.state !== "ready") return [400, { message: "Conjunto de origem inexistente ou não pronto." }];
        db.prepare(`INSERT INTO eval_datasets (tag, created_at, params_json, items_json, info_json, state) VALUES (?,?,?,?,?, 'ready')
          ON CONFLICT(tag) DO UPDATE SET created_at=excluded.created_at, params_json=excluded.params_json, items_json=excluded.items_json, info_json=excluded.info_json, state='ready', error=NULL`)
          .run(tag, new Date().toISOString(), JSON.stringify({ ...src.params, fromTag: src.tag }), JSON.stringify(src.items), JSON.stringify({ ...src.info, copiedFrom: src.tag }));
        return [201, { tag, state: "ready", items: src.items.length, copiedFrom: src.tag }];
      }
      const params = { perClass: req.body?.perClass, seed: req.body?.seed, maxPages: req.body?.maxPages, pageSize: req.body?.pageSize, queries: req.body?.queries, excludeTags: req.body?.excludeTags };
      db.prepare(`INSERT INTO eval_datasets (tag, created_at, params_json, items_json, info_json, state) VALUES (?,?,?,?,?, 'building')
        ON CONFLICT(tag) DO UPDATE SET created_at=excluded.created_at, params_json=excluded.params_json, state='building', error=NULL`)
        .run(tag, new Date().toISOString(), JSON.stringify(params), "[]", "{}");
      buildDataset(tag, params);
      return [202, { tag, state: "building" }];
    },
    getDataset(req) {
      const ds = getDataset(req.params.tag);
      if (!ds) return [404, { message: "Conjunto não encontrado." }];
      return [200, req.query.items === "0" ? { ...ds, items: undefined, nItems: ds.items.length } : ds];
    },
    startRun(req) {
      const tag = String(req.body?.tag || "");
      const ds = getDataset(tag);
      if (!ds || ds.state !== "ready") return [400, { message: "Conjunto inexistente ou ainda não pronto." }];
      const conditions = (Array.isArray(req.body?.conditions) ? req.body.conditions : ["full", "blind"]).filter((c) => c === "full" || c === "blind");
      if (!conditions.length) return [400, { message: "Condições válidas: full, blind." }];
      runJob(tag, conditions, Number(req.body?.concurrency || 2), req.user.id);
      return [202, { tag, conditions, state: "running" }];
    },
    status(req) {
      const tag = req.params.tag;
      const ds = getDataset(tag);
      if (!ds) return [404, { message: "Conjunto não encontrado." }];
      const job = getJob(tag);
      const counts = db.prepare("SELECT condition, status, COUNT(*) AS n FROM eval_runs WHERE tag = ? GROUP BY condition, status").all(tag);
      return [200, { tag, dataset: { state: ds.state, error: ds.error, info: ds.info, items: ds.items.length }, job, runs: counts, active: running.has(tag) }];
    },
    metrics(req) {
      const ds = getDataset(req.params.tag);
      if (!ds) return [404, { message: "Conjunto não encontrado." }];
      const m = computeMetrics(ds.items, getRuns(ds.tag), prices());
      if (req.query.errors === "0") for (const c of Object.values(m.conditions)) c.errors = c.errors.length;
      return [200, { tag: ds.tag, datasetInfo: ds.info, ...m }];
    },
    runs(req) {
      const ds = getDataset(req.params.tag);
      if (!ds) return [404, { message: "Conjunto não encontrado." }];
      return [200, { tag: ds.tag, items: ds.items, runs: getRuns(ds.tag) }];
    },
    annotation(req) {
      const ds = getDataset(req.params.tag);
      if (!ds) return [404, { message: "Conjunto não encontrado." }];
      const s = annotationSample(ds.items, getRuns(ds.tag), { claims: Number(req.query.claims || 30), perClaim: Number(req.query.perClaim || 5), seed: Number(req.query.seed || 7) });
      return [200, { tag: ds.tag, ...s }];
    },
  };

  app.get("/admin/eval/live-check", requireAuth, requireAdmin, async (req, res) => res.json(await liveCheck(req.user.id)));
  app.get("/api/eval/live-check", apiAuth, async (req, res) => {
    if (!isAdmin(req.user)) return res.status(403).json({ message: "Somente administradores." });
    res.json(await liveCheck(req.user.id));
  });

  const web = (h) => (req, res) => { const [code, body] = handlers[h](req); res.status(code).json(body); };
  const api = (h) => (req, res) => {
    if (!isAdmin(req.user)) return res.status(403).json({ message: "Somente administradores." });
    const [code, body] = handlers[h](req); res.status(code).json(body);
  };
  const routes = [
    ["post", "/eval/dataset", "createDataset"], ["get", "/eval/dataset/:tag", "getDataset"], ["post", "/eval/run", "startRun"],
    ["get", "/eval/status/:tag", "status"], ["get", "/eval/metrics/:tag", "metrics"], ["get", "/eval/runs/:tag", "runs"],
    ["get", "/eval/annotation/:tag", "annotation"],
  ];
  for (const [method, path, h] of routes) {
    app[method]("/admin" + path, requireAuth, requireAdmin, web(h));
    app[method]("/api" + path, apiAuth, api(h));
  }
}

module.exports = { mountEvaluation, goldFromRating, isBrazilianFactChecker, isHealthClaim, topicOf, selectClaims, compactResult,
  computeMetrics, annotationSample, cohenKappa, wilson, norm, normUrl, DEFAULT_QUERIES };
