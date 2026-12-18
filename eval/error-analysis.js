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
//     verdict follows the rating rule of the prompt (one rating, or "suspeito" when the agencies disagree).
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { goldFromRating } = require("../lib/evaluation");

const VERDICT_TO_LABEL = { provavelmente_falso: "false", suspeito: "misleading", provavelmente_verdadeiro: "true", nao_verificado: "abstain" };
const KEPT = new Set(["mesma_alegacao", "relacionada"]);

function inc(obj, key, by = 1) { obj[key] = (obj[key] || 0) + by; }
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
module.exports = { analyse };
