#!/usr/bin/env node
// Evaluates the heuristic media screening (lib/media-screening.js) on labelled images, also after the
// transformations that images go through in messaging apps.
//
//   node eval/media-eval.js <manifest.csv>
//
// manifest.csv columns: path,label[,source,license]   (label: authentic | generated; path relative to the CSV)
// Variants: original; jpeg75 (re-encoded, metadata removed); messaging (longest side 1600 px, JPEG quality 70,
// metadata removed, as messaging apps do); screenshot (image on a larger canvas, saved as PNG).
// Output: eval/results/media-scores.csv and eval/results/media-metrics.json
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sharp = require("sharp");
const { parseCsv, toCsv, writeResult } = require("./lib");
const { detectAIInImageFallback } = require("../lib/media-screening");

const THRESHOLD = 0.68; // value the interface used before v1.1.0 to label an image as AI-generated

const VARIANTS = {
  original: async (src) => fs.readFileSync(src),
  jpeg75: async (src) => sharp(src).jpeg({ quality: 75 }).toBuffer(),
  messaging: async (src) => sharp(src).resize(1600, 1600, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 70 }).toBuffer(),
  screenshot: async (src) => {
    const { data, info } = await sharp(src).resize(1080, 1080, { fit: "inside", withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
    return sharp({ create: { width: info.width + 80, height: info.height + 360, channels: 3, background: { r: 245, g: 245, b: 245 } } })
      .composite([{ input: data, top: 220, left: 40 }]).png().toBuffer();
  },
};

// Area under the ROC curve (probability that a generated image scores above an authentic one; ties count half)
function auc(pos, neg) {
  if (!pos.length || !neg.length) return null;
  let s = 0;
  for (const p of pos) for (const n of neg) s += p > n ? 1 : p === n ? 0.5 : 0;
  return s / (pos.length * neg.length);
}

async function main() {
  const manifest = process.argv[2];
  if (!manifest) { console.log("usage: node eval/media-eval.js <manifest.csv>"); process.exit(1); }
  const base = path.dirname(path.resolve(manifest));
  const items = parseCsv(fs.readFileSync(manifest, "utf8")).filter((r) => r.path && /^(authentic|generated)$/.test(r.label));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "media-eval-"));
  const rows = [];
  for (const it of items) {
    for (const [variant, make] of Object.entries(VARIANTS)) {
      const file = path.join(tmp, `${rows.length}.img`);
      fs.writeFileSync(file, await make(path.join(base, it.path)));
      const r = await detectAIInImageFallback(file);
      const fired = Object.entries(r.techniques || {}).filter(([, t]) => t.score > 0).map(([k]) => k.replace(/^\d+_/, ""));
      rows.push({ path: it.path, label: it.label, variant, score: r.aiProbability, flagged: r.aiProbability > THRESHOLD ? 1 : 0, exif: r.details?.hasExif ? 1 : 0, indicators: fired.join(" ") });
    }
    process.stdout.write(".");
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  process.stdout.write("\n");
  const metrics = {};
  for (const variant of Object.keys(VARIANTS)) {
    const v = rows.filter((r) => r.variant === variant);
    const pos = v.filter((r) => r.label === "generated"), neg = v.filter((r) => r.label === "authentic");
    metrics[variant] = {
      authentic: neg.length, generated: pos.length,
      auc: auc(pos.map((r) => r.score), neg.map((r) => r.score)),
      falsePositiveRate: neg.length ? neg.filter((r) => r.flagged).length / neg.length : null,
      truePositiveRate: pos.length ? pos.filter((r) => r.flagged).length / pos.length : null,
      authenticScores: neg.map((r) => r.score), generatedScores: pos.map((r) => r.score),
    };
  }
  console.log(writeResult("media-scores.csv", toCsv(rows)));
  console.log(writeResult("media-metrics.json", { threshold: THRESHOLD, metrics }));
  for (const [k, m] of Object.entries(metrics)) console.log(`${k}: AUC=${m.auc} FPR=${m.falsePositiveRate} TPR=${m.truePositiveRate} (n=${m.authentic}+${m.generated})`);
}

main().catch((e) => { console.error(e); process.exit(1); });
