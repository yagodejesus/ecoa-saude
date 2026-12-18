// Unit tests of the evaluation harness (lib/evaluation.js): label mapping, filters and metrics.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const ev = require("../lib/evaluation");

test("fact-checker ratings map to the three reference labels", () => {
  const cases = {
    "Falso": "false", "FALSO": "false", "#FAKE": "false", "É falso": "false", "Boato": "false", "Montagem": "false",
    "Enganoso": "misleading", "Distorcido": "misleading", "Exagerado": "misleading", "Impreciso": "misleading",
    "Sem contexto": "misleading", "Fora de contexto": "misleading", "Não é bem assim": "misleading", "Parcialmente falso": "misleading",
    "Verdadeiro": "true", "#FATO": "true", "Comprovado": "true", "Verdade": "true",
    "Verdadeiro, mas": null, "Ainda é cedo para dizer": null, "Sátira": null, "Insustentável": null,
    "Contraditório": null, "Subestimado": null, "Sem evidências": null, "": null,
  };
  for (const [rating, gold] of Object.entries(cases)) assert.equal(ev.goldFromRating(rating), gold, rating);
});

test("only Brazilian fact-checkers and health claims enter the set", () => {
  assert.ok(ev.isBrazilianFactChecker("https://www.aosfatos.org/noticias/x"));
  assert.ok(ev.isBrazilianFactChecker("https://lupa.uol.com.br/jornalismo/2024/01/01/x"));
  assert.ok(ev.isBrazilianFactChecker("https://g1.globo.com/fato-ou-fake/noticia/x.ghtml"));
  assert.ok(!ev.isBrazilianFactChecker("https://www.politifact.com/x"));
  assert.ok(!ev.isBrazilianFactChecker("https://example.org/checagem/x"));
  assert.ok(ev.isHealthClaim("Chá de alho cura a gripe"));
  assert.ok(ev.isHealthClaim("Vacina contra covid altera o DNA"));
  assert.ok(ev.isHealthClaim("O SUS vai parar de oferecer insulina"));
  assert.ok(!ev.isHealthClaim("Candidato promete reduzir impostos sobre gasolina"));
  assert.ok(!ev.isHealthClaim("Suspeito foi preso em São Paulo"));
  assert.equal(ev.topicOf("Vacina da covid causa infarto"), "vaccines");
  assert.equal(ev.topicOf("Máscaras não protegem contra a covid"), "covid19");
  assert.equal(ev.topicOf("Surto de dengue no Pará"), "other_infectious");
  assert.equal(ev.topicOf("Chá de boldo cura o fígado"), "treatments_cures");
  assert.equal(ev.topicOf("Açúcar causa diabetes em crianças"), "chronic_diet");
});

test("stratified selection is reproducible and drops duplicates", () => {
  const rv = (rating, slug) => [{ publisher: { name: "Aos Fatos" }, textualRating: rating, url: `https://www.aosfatos.org/${slug}` }];
  const raw = [{ query: "q", claims: [
    { text: "Vacina contra covid altera o DNA humano", claimReview: rv("Falso", "a") },
    { text: "Vacina contra covid altera o DNA humano", claimReview: rv("Falso", "b") },
    { text: "Chá de alho com limão cura a gripe", claimReview: rv("Falso", "c") },
    { text: "Vacina da gripe pode causar reação leve no braço", claimReview: rv("Verdadeiro", "d") },
    { text: "Remédio contra verme cura covid em três dias", claimReview: rv("Enganoso", "e") },
  ] }];
  const a = ev.selectClaims(raw, { perClass: 1, seed: 3 });
  const b = ev.selectClaims(raw, { perClass: 1, seed: 3 });
  assert.deepEqual(a.items, b.items);
  assert.equal(a.items.length, 3);
  assert.deepEqual(a.available, { false: 2, misleading: 1, true: 1 });
  assert.equal(a.dropped.duplicate, 1);
  const held = ev.selectClaims(raw, { perClass: 5, seed: 3, excludeUrls: ["https://aosfatos.org/c"] });
  assert.equal(held.dropped.excluded, 1);
  assert.ok(!held.items.some((x) => x.url.endsWith("/c")));
});

test("Cohen's kappa and Wilson interval", () => {
  const k = ev.cohenKappa(["a", "a", "b", "b", "a", "b"], ["a", "a", "b", "a", "a", "b"]);
  assert.equal(k.n, 6);
  assert.equal(k.agreement, 0.833);
  assert.equal(k.kappa, 0.667);
  assert.deepEqual(ev.cohenKappa(["x", ""], ["x", "y"]), { n: 1, agreement: 1, kappa: 1 });
  const [lo, hi] = ev.wilson(8, 10);
  assert.ok(Math.abs(lo - 0.4902) < 1e-3 && Math.abs(hi - 0.9433) < 1e-3, `${lo} ${hi}`);
});

test("metrics: accuracy, abstention, macro-F1, guard and evidence levels", () => {
  const items = [
    { id: "C1", gold: "false", topic: "vaccines", claim: "a", rating: "Falso", publisher: "P" },
    { id: "C2", gold: "false", topic: "vaccines", claim: "b", rating: "Falso", publisher: "P" },
    { id: "C3", gold: "misleading", topic: "covid19", claim: "c", rating: "Enganoso", publisher: "P" },
    { id: "C4", gold: "true", topic: "covid19", claim: "d", rating: "Verdadeiro", publisher: "P" },
  ];
  const res = (verdict, level, extra = {}) => ({ status: "ok", verdict, modelVerdict: verdict, evidence: { level }, goldRank: -1,
    factChecks: [], news: [], reasons: [], factChecksRetrieved: 0, newsRetrieved: 0,
    meta: { timings: { totalMs: 1000 }, usage: { promptTokens: 1000, completionTokens: 100 } }, ...extra });
  const runs = [
    { itemId: "C1", condition: "full", status: "ok", result: res("provavelmente_falso", "checagem_da_alegacao", { goldRank: 0 }) },
    { itemId: "C2", condition: "full", status: "ok", result: res("nao_verificado", "insuficiente", { downgraded: true, modelVerdict: "provavelmente_falso" }) },
    { itemId: "C3", condition: "full", status: "ok", result: res("provavelmente_falso", "checagens_relacionadas") },
    { itemId: "C4", condition: "full", status: "ok", result: res("provavelmente_verdadeiro", "noticias") },
  ];
  const m = ev.computeMetrics(items, runs, { priceInPerM: 0.15, priceOutPerM: 0.6 }).conditions.full;
  assert.equal(m.overall.n, 4);
  assert.equal(m.overall.accuracy, 0.5);
  assert.equal(m.overall.coverage, 0.75);
  assert.equal(m.overall.selectiveAccuracy, 0.667);
  // false: P = 1/2, R = 1/2 → F1 0.5; misleading: 0; true: 1 → macro 0.5
  assert.equal(m.overall.macroF1, 0.5);
  assert.equal(m.overall.confusion.misleading.false, 1);
  assert.equal(m.downgrades.n, 1);
  assert.equal(m.downgrades.modelVerdictWasCorrect, 1);
  assert.equal(m.negativeVerdicts.withoutSameClaimEvidence, 1);
  assert.equal(m.byEvidenceLevel.insuficiente.n, 1);
  assert.equal(m.insufficientEvidence.nonAbstainingVerdicts, 0);
  assert.equal(m.retrieval.goldRetrieved, 1);
  assert.ok(Math.abs(m.performance.costPerCheckUSD.mean - 0.00021) < 1e-9);
  assert.equal(m.errors.length, 2);
});

test("attribution check: outlet, stated rating and news date of each reason", () => {
  const { checkAttribution, outletsIn, attributedRatings } = require("../eval/error-analysis");
  assert.deepEqual([...outletsIn("O Estadão noticiou que...")], ["estadao"]);
  assert.deepEqual([...outletsIn("chá de folha de mamão")], []);
  assert.deepEqual([...attributedRatings("O Estadão classificou a postagem como enganosa.")], ["misleading"]);
  assert.deepEqual([...attributedRatings("O vídeo foi editado, segundo a agência.")], []);
  const res = {
    factChecks: [{ id: "F1", reviews: [{ publisher: "Estadão", rating: "Enganoso", url: "https://www.estadao.com.br/estadao-verifica/x" }] }],
    news: [{ id: "N1", source: "G1", title: "Vacina contra gripe é liberada - G1", date: "Fri, 30 Oct 2026 07:00:00 GMT" }],
    reasons: [
      { text: "O Estadão desmentiu o estudo, classificando essa informação como falsa.", sources: ["F1"] }, // wrong rating
      { text: "O G1 noticiou em 30/10/2026 que a vacina foi liberada.", sources: ["N1"] },                  // right outlet and date
      { text: "A Folha de S.Paulo informou que a vacina é segura.", sources: ["N1"] },                     // wrong outlet
    ],
  };
  const acc = { reasonsWithSources: 0, outletNamed: 0, outletMatches: 0, ratingStated: 0, ratingMatches: 0, newsDated: 0, newsDateMatches: 0 };
  const bad = [];
  checkAttribution(res, acc, bad, "T1");
  assert.deepEqual(acc, { reasonsWithSources: 3, outletNamed: 3, outletMatches: 2, ratingStated: 1, ratingMatches: 0, newsDated: 1, newsDateMatches: 1 });
  assert.deepEqual(bad.map((b) => b.kind).sort(), ["outlet", "rating"]);
});
