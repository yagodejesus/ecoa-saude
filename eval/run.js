#!/usr/bin/env node
// Command-line client of the evaluation harness (lib/evaluation.js). The server does the work with its own
// keys; this script only starts it and saves the results. See eval/README.md.
//
//   ECOA_URL=https://... ECOA_TOKEN=<admin API token> node eval/run.js <command> <tag> [options]
//
//   build <tag> [--per-class 40] [--seed 2026]    builds the claim set (Google Fact Check Tools API)
//   run <tag> [--conditions full,blind] [--concurrency 2]
//   status <tag>
//   metrics <tag>       → eval/results/<tag>-metrics.json and <tag>-errors.csv
//   export <tag>        → eval/results/<tag>-runs.json and <tag>-claims.csv
//   annotation <tag> [--claims 30] [--per-claim 5]
//                       → eval/results/<tag>-annotation-{scope,relevance,support,key}.csv
"use strict";

const { apiClient, toCsv, writeResult } = require("./lib");

function opt(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function main() {
  const [cmd, tag] = process.argv.slice(2);
  if (!cmd || !tag) { console.log("usage: node eval/run.js <build|run|status|metrics|export|annotation> <tag> [options]"); process.exit(1); }
  const call = apiClient();
  const must = (r, ...ok) => { if (!ok.includes(r.status)) throw new Error(`${r.status}: ${r.text.slice(0, 300)}`); return r.json; };

  if (cmd === "build") {
    must(await call("POST", "/api/eval/dataset", { tag, perClass: Number(opt("per-class", 40)), seed: Number(opt("seed", 2026)) }), 202);
    for (;;) {
      const s = must(await call("GET", `/api/eval/status/${tag}`), 200);
      if (s.dataset.state !== "building") { console.log(JSON.stringify(s.dataset, null, 2)); break; }
      process.stdout.write("."); await sleep(3000);
    }
  } else if (cmd === "run") {
    const conditions = String(opt("conditions", "full,blind")).split(",");
    must(await call("POST", "/api/eval/run", { tag, conditions, concurrency: Number(opt("concurrency", 2)) }), 202);
    for (;;) {
      const s = must(await call("GET", `/api/eval/status/${tag}`), 200);
      process.stdout.write(`\r${s.job?.done ?? 0}/${s.job?.total ?? "?"} (failed: ${s.job?.failed ?? 0})   `);
      if (s.job && s.job.state !== "running") { console.log(`\n${s.job.state}`); break; }
      await sleep(5000);
    }
  } else if (cmd === "status") {
    console.log(JSON.stringify(must(await call("GET", `/api/eval/status/${tag}`), 200), null, 2));
  } else if (cmd === "metrics") {
    const m = must(await call("GET", `/api/eval/metrics/${tag}`), 200);
    const errors = Object.entries(m.conditions).flatMap(([cond, c]) => c.errors.map((e) => ({ condition: cond, ...e })));
    console.log(writeResult(`${tag}-metrics.json`, m));
    console.log(writeResult(`${tag}-errors.csv`, toCsv(errors, ["condition", "id", "gold", "pred", "modelPred", "level", "topic", "publisher", "rating", "claim", "summary"])));
    for (const [cond, c] of Object.entries(m.conditions)) {
      console.log(`${cond}: n=${c.overall.n} accuracy=${c.overall.accuracy} coverage=${c.overall.coverage} selective=${c.overall.selectiveAccuracy} macroF1=${c.overall.macroF1}`);
    }
  } else if (cmd === "export") {
    const d = must(await call("GET", `/api/eval/runs/${tag}`), 200);
    console.log(writeResult(`${tag}-runs.json`, d));
    console.log(writeResult(`${tag}-claims.csv`, toCsv(d.items, ["id", "gold", "rating", "publisher", "reviewDate", "topic", "claim", "url"])));
  } else if (cmd === "annotation") {
    const a = must(await call("GET", `/api/eval/annotation/${tag}?claims=${opt("claims", 30)}&perClaim=${opt("per-claim", 5)}`), 200);
    const d = must(await call("GET", `/api/eval/dataset/${tag}`), 200);
    console.log(writeResult(`${tag}-annotation-scope.csv`, toCsv(d.items.map((it) => ({ claim_id: it.id, claim: it.claim, publisher: it.publisher, rating: it.rating,
      reference_label: { false: "falso", misleading: "enganoso", true: "verdadeiro" }[it.gold], health: "", label_ok: "", notes: "" })))));
    console.log(writeResult(`${tag}-annotation-relevance.csv`, toCsv(a.relevance.map((x) => ({ ...x, label: "", notes: "" })))));
    console.log(writeResult(`${tag}-annotation-support.csv`, toCsv(a.support.map((x) => ({ ...x, label: "", notes: "" })))));
    console.log(writeResult(`${tag}-annotation-key.csv`, toCsv(a.key)));
  } else {
    throw new Error(`unknown command: ${cmd}`);
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
