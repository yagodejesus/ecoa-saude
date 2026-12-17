// Helpers shared by the command-line evaluation scripts (see eval/README.md).
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const RESULTS_DIR = path.join(__dirname, "results");

function csvCell(v) {
  const s = v == null ? "" : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s; // keeps spreadsheets from running cell text as a formula
  return /[",\n;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
function toCsv(rows, columns) {
  const cols = columns || Object.keys(rows[0] || {});
  return "\ufeff" + [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n";
}
function parseCsv(text) {
  const t = String(text).replace(/^\ufeff/, "");
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) {
      if (ch === '"' && t[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head = [], ...body] = rows;
  return body.filter((r) => r.some((c) => c !== "")).map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? "").trim()])));
}

// Client for the evaluation routes of an Ecoa Saúde server, with the API token of an administrator account
function apiClient() {
  const base = (process.env.ECOA_URL || "http://localhost:3000").replace(/\/+$/, "");
  const token = process.env.ECOA_TOKEN || "";
  if (!token) throw new Error("Set ECOA_TOKEN to the API token of an administrator account (see eval/README.md).");
  return async function call(method, route, body) {
    const r = await fetch(base + route, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: r.status, json, text };
  };
}

function writeResult(name, content) {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const p = path.join(RESULTS_DIR, name);
  fs.writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return p;
}

module.exports = { RESULTS_DIR, toCsv, parseCsv, apiClient, writeResult };
