// Error analysis of an evaluation run from its saved files (no server or API key needed).
//
//   node eval/error-analysis.js v110-test        reads eval/results/v110-test-dataset.json and -runs.jsonl
//                                                and writes eval/results/v110-test-error-analysis.json
//
// It reports, for each condition (full, blind):
//   - how the relevance step labelled the reference fact-check when the search returned it;
//   - accuracy with and without the reference fact-check among the retrieved items;
//   - whether every source cited in a reason is an item that the relevance step kept;
//   - the errors by reference label, system verdict and evidence level;
//   - for checks based on a fact-check of the same claim: whether the agencies agreed and whether the
//     verdict follows the rating rule of the prompt (one rating, or "suspeito" when the agencies disagree);
//   - attribution: whether what a reason says about its sources (the outlet, the rating of a fact-check, the
//     date of a news item) matches the items it cites. This checks attribution only, not whether the content
//     of a reason follows from its sources.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { goldFromRating } = require("../lib/evaluation");

const VERDICT_TO_LABEL = { provavelmente_falso: "false", suspeito: "misleading", provavelmente_verdadeiro: "true", nao_verificado: "abstain" };
const KEPT = new Set(["mesma_alegacao", "relacionada"]);

function inc(obj, key, by = 1) { obj[key] = (obj[key] || 0) + by; }

// ---------------------------------------------------------------- attribution of reasons
const fold = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
// outlets that reasons name, as they appear in the text, in fact-check publishers/URLs or in news sources
const OUTLETS = {
  estadao: [/\bestadao\b/], uol: [/\buol\b/, /\bbol\b/], aosfatos: [/\baos fatos\b/], afp: [/\bafp\b/],
  comprova: [/\bcomprova\b/], lupa: [/\blupa\b/], g1: [/\bg1\b/, /fato ou fake/], folha: [/\bfolha de s/, /\bfolha -/, /\bfolha$/],
  publica: [/agencia publica/], observador: [/\bobservador\b/], poligrafo: [/\bpoligrafo\b/], boatos: [/boatos\.org/],
  efarsas: [/e-farsas/], reuters: [/\breuters\b/], veja: [/\bveja\b/], cnn: [/\bcnn\b/], agenciabrasil: [/agencia brasil/],
  metropoles: [/\bmetropoles\b/], globo: [/\bglobo\b/], bbc: [/\bbbc\b/], sbt: [/\bsbt\b/], r7: [/\br7\b/],
  exame: [/\bexame\b/], drauzio: [/drauzio/], correio: [/correio braziliense/], cartacapital: [/carta ?capital/],
  istoe: [/\bistoe\b/], jovempan: [/jovem pan/], poder360: [/poder ?360/], piaui: [/\bpiaui\b/],
};
function outletsIn(text) {
  const t = fold(text);
  return new Set(Object.entries(OUTLETS).filter(([, pats]) => pats.some((p) => p.test(t))).map(([k]) => k));
}
// a rating attributed to a source: "classificou a alegação como enganosa", "considerou o conteúdo como falso"...
const ATTRIBUTED = /(classific\w*|consider\w*|rotul\w*|avali\w*|apont\w*|qualific\w*|julg\w*)\s+(?:[\w#"'\u201c\u201d-]+\s+){0,8}?como\s+["'\u201c]?(#?\w+(?:\s+de\s+contexto)?)/g;
function ratingClass(word) {
  const w = fold(word);
  if (/^(falso|falsa|falsos|falsas|fake|#fake|boato|mentira|errad|incorret)/.test(w)) return "false";
  if (/^(enganos|distorcid|exagerad|imprecis|sem contexto|fora de contexto|descontextualizad|parcialmente)/.test(w)) return "misleading";
  if (/^(verdadeir|corret|fato\b|#fato)/.test(w)) return "true";
  return null;
}
function attributedRatings(text) {
  const out = new Set();
  for (const m of fold(text).matchAll(ATTRIBUTED)) { const c = ratingClass(m[2]); if (c) out.add(c); }
  return out;
}
const dayOf = (y, m, d) => Date.UTC(y, m - 1, d) / 86400000;
function datesIn(text) {
  return [...String(text).matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)]
    .map(([, d, m, y]) => [Number(d), Number(m), Number(y)]).filter(([d, m]) => m >= 1 && m <= 12 && d >= 1 && d <= 31)
    .map(([d, m, y]) => dayOf(y, m, d));
}
function newsDay(s) {
  const t = new Date(s);
  return Number.isNaN(t.getTime()) ? null : dayOf(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
function checkAttribution(res, acc, examples, itemId) {
  const byId = new Map([...(res.factChecks || []), ...(res.news || [])].map((e) => [e.id, e]));
  for (const x of res.reasons || []) {
    const cited = (x.sources || []).map((id) => byId.get(id)).filter(Boolean);
    if (!cited.length) continue;
    acc.reasonsWithSources++;
    const fcs = cited.filter((e) => Array.isArray(e.reviews) && e.reviews.length);
    const news = cited.filter((e) => !Array.isArray(e.reviews));
    const named = outletsIn(x.text);
    if (named.size) {
      const have = new Set();
      for (const e of fcs) for (const o of outletsIn(`${e.reviews[0].publisher || ""} ${String(e.reviews[0].url || "").replace(/[./_-]/g, " ")}`)) have.add(o);
      for (const e of news) for (const o of outletsIn(`${e.source || ""} - ${String(e.title || "").split(" - ").pop()}`)) have.add(o);
      acc.outletNamed++;
      if ([...named].some((o) => have.has(o))) acc.outletMatches++;
      else examples.push({ itemId, kind: "outlet", named: [...named], cited: [...have], reason: x.text.slice(0, 200) });
    }
    const stated = attributedRatings(x.text);
    const ratings = new Set(fcs.map((e) => goldFromRating(e.reviews[0].rating)).filter(Boolean));
    if (stated.size && ratings.size) {
      acc.ratingStated++;
      if ([...stated].every((c) => ratings.has(c))) acc.ratingMatches++;
      else examples.push({ itemId, kind: "rating", stated: [...stated], cited: [...ratings], reason: x.text.slice(0, 200) });
    }
    const dates = datesIn(x.text);
    const newsDays = news.map((e) => newsDay(e.date)).filter((d) => d != null);
    if (dates.length && newsDays.length && !fcs.length) {
      acc.newsDated++;
      if (dates.every((d) => newsDays.some((n) => Math.abs(d - n) <= 1))) acc.newsDateMatches++;
      else examples.push({ itemId, kind: "date", reason: x.text.slice(0, 200) });
    }
  }
}
function share(a, b) { return b ? Math.round((a / b) * 1000) / 1000 : null; }

function analyse(items, runs, condition) {
  const rs = runs.filter((r) => r.condition === condition && r.status === "ok" && r.result);
  const out = {
    runs: rs.length,
    referenceFactCheck: { retrieved: 0, labels: {}, correctWhenRetrieved: 0, notRetrieved: 0, correctWhenNotRetrieved: 0,
      notRetrievedButOtherSameClaimCheck: 0, notRetrievedAndNoFactCheck: 0 },
    citations: { reasons: 0, reasonsWithoutSource: 0, cited: 0, citedNotKept: 0, citedUnknown: 0 },
    errors: {},
    sameClaimChecks: { claims: 0, agenciesAgree: 0, agenciesDisagree: 0, verdictFollowsRule: 0, ruleMatchesReference: 0,
      errors: 0, errorsWithDisagreement: 0, errorsAgainstRule: 0, errorsFollowingRule: 0 },
    examples: {},
    attribution: { reasonsWithSources: 0, outletNamed: 0, outletMatches: 0, ratingStated: 0, ratingMatches: 0,
      newsDated: 0, newsDateMatches: 0, mismatches: [] },
  };
  for (const r of rs) {
    const it = items.get(r.itemId); const res = r.result;
    const pred = VERDICT_TO_LABEL[res.verdict] || "abstain";
    const level = res.evidence?.level || "insuficiente";
    const fcs = res.factChecks || []; const news = res.news || [];
    const ok = pred === it.gold;

    const ref = out.referenceFactCheck;
    if (res.goldRank >= 0) {
      ref.retrieved++; if (ok) ref.correctWhenRetrieved++;
      inc(ref.labels, res.goldRank < fcs.length ? fcs[res.goldRank].relevance || "none" : "beyond_saved_list");
    } else {
      ref.notRetrieved++; if (ok) ref.correctWhenNotRetrieved++;
      if (fcs.some((f) => f.relevance === "mesma_alegacao")) ref.notRetrievedButOtherSameClaimCheck++;
      if (!res.factChecksRetrieved) ref.notRetrievedAndNoFactCheck++;
    }

    checkAttribution(res, out.attribution, out.attribution.mismatches, r.itemId);

    const label = new Map([...fcs, ...news].map((e) => [e.id, e.relevance]));
    for (const x of res.reasons || []) {
      out.citations.reasons++;
      if (!x.sources?.length) out.citations.reasonsWithoutSource++;
      for (const id of x.sources || []) {
        out.citations.cited++;
        if (!label.has(id)) out.citations.citedUnknown++;
        else if (!KEPT.has(label.get(id))) out.citations.citedNotKept++;
      }
    }

    if (!ok) {
      const k = `${it.gold}->${pred}@${level}`;
      inc(out.errors, k);
      (out.examples[k] = out.examples[k] || []).length < 5 && out.examples[k].push(r.itemId);
    }

    if (level === "checagem_da_alegacao") {
      const s = out.sameClaimChecks; s.claims++;
      const ratings = fcs.filter((f) => f.relevance === "mesma_alegacao")
        .map((f) => goldFromRating(f.reviews?.[0]?.rating)).filter(Boolean);
      const kinds = new Set(ratings);
      const disagree = kinds.size > 1;
      const rule = !kinds.size ? null : disagree ? "misleading" : [...kinds][0];
      if (disagree) s.agenciesDisagree++; else s.agenciesAgree++;
      if (rule && pred === rule) s.verdictFollowsRule++;
      if (rule && rule === it.gold) s.ruleMatchesReference++;
      if (!ok) {
        s.errors++; if (disagree) s.errorsWithDisagreement++;
        if (rule && pred !== rule) s.errorsAgainstRule++;
        if (rule && pred === rule) s.errorsFollowingRule++; // the agencies' ratings differ from the reference label
      }
    }
  }
  const ref = out.referenceFactCheck;
  ref.accuracyWhenRetrieved = share(ref.correctWhenRetrieved, ref.retrieved);
  ref.accuracyWhenNotRetrieved = share(ref.correctWhenNotRetrieved, ref.notRetrieved);
  out.sameClaimChecks.verdictFollowsRuleShare = share(out.sameClaimChecks.verdictFollowsRule, out.sameClaimChecks.claims);
  out.sameClaimChecks.ruleMatchesReferenceShare = share(out.sameClaimChecks.ruleMatchesReference, out.sameClaimChecks.claims);
  out.errors = Object.fromEntries(Object.entries(out.errors).sort((a, b) => b[1] - a[1]));
  return out;
}

function main() {
  const tag = process.argv[2];
  if (!tag || !/^[a-zA-Z0-9_.-]+$/.test(tag)) { console.error("Usage: node eval/error-analysis.js <tag>"); process.exit(1); }
  const dir = path.join(__dirname, "results");
  const ds = JSON.parse(fs.readFileSync(path.join(dir, `${tag}-dataset.json`), "utf8"));
  const items = new Map(ds.items.map((it) => [it.id, it]));
  const runs = fs.readFileSync(path.join(dir, `${tag}-runs.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const conds = [...new Set(runs.map((r) => r.condition))];
  const report = { tag, items: items.size, conditions: Object.fromEntries(conds.map((c) => [c, analyse(items, runs, c)])) };
  const file = path.join(dir, `${tag}-error-analysis.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 1) + "\n");
  console.log(JSON.stringify(report, null, 1));
  console.error(`Saved ${path.relative(process.cwd(), file)}`);
}

if (require.main === module) main();
module.exports = { analyse, checkAttribution, outletsIn, attributedRatings };
