#!/usr/bin/env node
// Agreement between the two annotators and comparison with the system's own labels.
//
//   node eval/kappa.js <key.csv> <annotator-A-dir> <annotator-B-dir>
//
// Each annotator directory holds the three sheets filled in (scope.csv, relevance.csv, support.csv) with the
// columns written by `node eval/run.js annotation`. Labels:
//   scope.csv      health: sim | nao        label_ok: sim | nao
//   relevance.csv  label: mesma_alegacao | relacionada | irrelevante
//   support.csv    label: sustentado | parcial | nao_sustentado
// Output: eval/results/annotation-agreement.json
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { parseCsv, writeResult } = require("./lib");
const { cohenKappa, wilson } = require("../lib/evaluation");

const ALLOWED = {
  health: ["sim", "nao"], label_ok: ["sim", "nao"],
  relevance: ["mesma_alegacao", "relacionada", "irrelevante"],
  support: ["sustentado", "parcial", "nao_sustentado"],
};
const clean = (v) => String(v || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s-]+/g, "_");
const r3 = (x) => (x == null ? null : Math.round(x * 1000) / 1000);
const share = (k, n) => ({ k, n, share: r3(n ? k / n : null), ci95: wilson(k, n).map(r3) });

function load(dir, name) {
  const p = path.join(dir, name);
  return fs.existsSync(p) ? parseCsv(fs.readFileSync(p, "utf8")) : [];
}
function pair(a, b, idCol, col, allowed) {
  const B = new Map(b.map((r) => [r[idCol], clean(r[col])]));
  const rows = a.map((r) => ({ id: r[idCol], a: clean(r[col]), b: B.get(r[idCol]) || "" }));
  const bad = rows.filter((r) => (r.a && !allowed.includes(r.a)) || (r.b && !allowed.includes(r.b)));
  if (bad.length) throw new Error(`invalid labels in column ${col}: ${bad.slice(0, 5).map((r) => `${r.id}=${r.a}/${r.b}`).join(", ")}`);
  return rows;
}

function main() {
  const [keyFile, dirA, dirB] = process.argv.slice(2);
  if (!keyFile || !dirA || !dirB) { console.log("usage: node eval/kappa.js <key.csv> <annotator-A-dir> <annotator-B-dir>"); process.exit(1); }
  const key = new Map(parseCsv(fs.readFileSync(keyFile, "utf8")).map((r) => [r.row_id, r]));
  const out = { generatedAt: new Date().toISOString() };

  // 1. Scope of the claim set
  const sA = load(dirA, "scope.csv"), sB = load(dirB, "scope.csv");
  if (sA.length) {
    const h = pair(sA, sB, "claim_id", "health", ALLOWED.health), l = pair(sA, sB, "claim_id", "label_ok", ALLOWED.label_ok);
    const both = (rows, v) => rows.filter((r) => r.a === v && r.b === v).length;
    out.scope = { health: { ...cohenKappa(h.map((r) => r.a), h.map((r) => r.b)), bothYes: both(h, "sim"), bothNo: both(h, "nao") },
      labelOk: { ...cohenKappa(l.map((r) => r.a), l.map((r) => r.b)), bothYes: both(l, "sim"), bothNo: both(l, "nao") },
      excludeIds: h.filter((r) => r.a === "nao" && r.b === "nao").map((r) => r.id).concat(l.filter((r) => r.a === "nao" && r.b === "nao").map((r) => r.id)) };
  }

  // 2. Relevance of the retrieved items, and the system's own relevance labels
  const rel = pair(load(dirA, "relevance.csv"), load(dirB, "relevance.csv"), "row_id", "label", ALLOWED.relevance);
  const binary = (v) => (v ? (v === "irrelevante" ? "irrelevante" : "relevante") : "");
  const agreed = rel.filter((r) => r.a && r.a === r.b).map((r) => ({ ...r, sys: key.get(r.id)?.system_relevance || "", cited: key.get(r.id)?.cited === "1" }));
  const agreedBin = rel.filter((r) => r.a && binary(r.a) === binary(r.b)).map((r) => ({ ...r, gold: binary(r.a), sys: binary(key.get(r.id)?.system_relevance || ""), cited: key.get(r.id)?.cited === "1" }));
  out.relevance = {
    threeWay: cohenKappa(rel.map((r) => r.a), rel.map((r) => r.b)),
    relevantVsIrrelevant: cohenKappa(rel.map((r) => binary(r.a)), rel.map((r) => binary(r.b))),
    agreedItems: agreedBin.length,
    // among the items both annotators judged irrelevant: how many the system had used or labelled relevant
    irrelevantByAnnotators: agreedBin.filter((r) => r.gold === "irrelevante").length,
    irrelevantLabelledRelevantBySystem: agreedBin.filter((r) => r.gold === "irrelevante" && r.sys === "relevante").length,
    irrelevantCitedBySystem: agreedBin.filter((r) => r.gold === "irrelevante" && r.cited).length,
    systemAgreement: share(agreedBin.filter((r) => r.sys && r.sys === r.gold).length, agreedBin.filter((r) => r.sys).length),
    systemThreeWayAgreement: share(agreed.filter((r) => r.sys === r.a).length, agreed.filter((r) => r.sys).length),
    citedItemsJudgedRelevant: share(agreedBin.filter((r) => r.cited && r.gold === "relevante").length, agreedBin.filter((r) => r.cited).length),
  };

  // 3. Support of the reasons by the sources they cite
  const sup = pair(load(dirA, "support.csv"), load(dirB, "support.csv"), "row_id", "label", ALLOWED.support);
  const agreedSup = sup.filter((r) => r.a && r.a === r.b);
  out.support = {
    kappa: cohenKappa(sup.map((r) => r.a), sup.map((r) => r.b)),
    agreedReasons: agreedSup.length,
    supported: share(agreedSup.filter((r) => r.a === "sustentado").length, agreedSup.length),
    partial: share(agreedSup.filter((r) => r.a === "parcial").length, agreedSup.length),
    unsupported: share(agreedSup.filter((r) => r.a === "nao_sustentado").length, agreedSup.length),
    disagreements: sup.filter((r) => r.a && r.b && r.a !== r.b).map((r) => r.id),
  };
  console.log(writeResult("annotation-agreement.json", out));
  console.log(JSON.stringify({ scope: out.scope && { health: out.scope.health, labelOk: out.scope.labelOk }, relevance: out.relevance.threeWay, support: out.support.kappa }, null, 1));
}

main();
