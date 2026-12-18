# Evaluation

This folder holds the evaluation used in the article. The server does the work, with its own keys, through
administrator-only routes (`lib/evaluation.js`). The scripts here only start it and save the results.

## 1. Claim set

`node eval/run.js build <tag>` asks the server to build a set of Portuguese health claims that Brazilian
fact-checkers have already rated. The server searches the Google Fact Check Tools API (language `pt-BR`) with
42 health terms (vaccines, infectious diseases, treatments and cures, chronic conditions and diet, health
services), up to 3 pages of 50 results per term, and keeps a claim only if:

- one of its reviews was published by a Brazilian fact-checker (`BR_FACTCHECK_DOMAINS`);
- the rating maps to one of three reference labels (`goldFromRating`):
  - **false**: falso, #fake, boato, montagem…;
  - **misleading**: enganoso, distorcido, exagerado, impreciso, sem contexto, não é bem assim, parcialmente falso…;
  - **true**: verdadeiro, #fato, comprovado…;
- the claim text itself is about health (`isHealthClaim`) and has 20–400 characters;
- it is not a repeat of a claim or review already kept.

Ratings that fit none of the labels (satire, "too early to tell", "unsupported", "contradictory", "true, but")
are left out. The server then draws the same number of claims per label (`--per-class`, default 40) with a fixed
seed (`--seed`, default 2026). Each claim also gets a health topic (`topicOf`), used in the analysis by category.

For the article, a first set of 122 claims (tag `v110b`) served as a development set: it exposed problems that
were fixed before release (its later runs are tagged `v110c`, before the last two fixes, and `v110-dev`, with
v1.1.0). The results reported come from a second set of 120 claims (`v110-test`, seed 2027) drawn afterwards
without the claims of the first (`excludeTags`), so the fixes were not tuned on it, and run once with v1.1.0.

## 2. Two conditions

`node eval/run.js run <tag>` checks every claim twice, as plain text, with the deployed pipeline:

- **full**: the pipeline as deployed. The agency's review of the claim is normally among the evidence, so this
  condition measures how well the system finds and relays an existing fact-check.
- **blind**: the agency's review is removed from the evidence (by URL), together with any review of a
  near-identical claim (word overlap ≥ 0.5) and any news headline that reproduces the claim or reports its
  fact-check. This simulates a rumour that no agency has checked yet, which is the harder case.

The clarification step is skipped (the claims are already single statements) and the runs are not counted in
any user's history or usage. Each run is stored with the verdict, the relevance labels the model gave to each
retrieved item, the reasons with their cited sources, the times, the tokens and any service failures.

## 3. Metrics

`node eval/run.js metrics <tag>` writes `results/<tag>-metrics.json` and `results/<tag>-errors.csv`:

- accuracy (abstentions count as errors), coverage (share of claims with a verdict other than "not verified"),
  selective accuracy (accuracy among those), macro-F1 over the three labels, confusion matrix, 95% Wilson
  intervals;
- the same by health topic and by the evidence level the interface shows;
- how often the guard turned a verdict without a cited relevant source into "not verified", and whether the
  model's verdict was right in those cases;
- negative verdicts (false or misleading) given without a fact-check of the same claim, and on claims the
  agencies rated true;
- retrieval: share of claims whose agency review was retrieved in the full condition (this separates query
  failures from missing coverage), items retrieved per claim, and the model's relevance labels;
- response times (median and 90th percentile, by stage), tokens per check, cost at the prices in
  `EVAL_PRICE_IN_PER_M` and `EVAL_PRICE_OUT_PER_M` (US$ per million tokens; defaults are those of gpt-4o-mini),
  and service failures.

## 4. Human annotation

`node eval/run.js annotation <tag>` draws 30 checked claims (half from each condition, balanced by label) and
writes four sheets:

- `scope`: every claim of the set, to confirm that it is a health claim and that the agency's rating fits the
  reference label;
- `relevance`: up to 5 retrieved items per sampled claim (the items cited by the system first, and at least one
  item the system judged irrelevant, when there is one);
- `support`: every reason that cites a source, with the text of the cited items;
- `key`: the system's own labels, kept apart so that the annotators do not see them.

Two annotators who did not develop the software fill in the sheets independently and without AI assistance,
following [annotation-guide.md](annotation-guide.md). `node eval/kappa.js <key.csv> <dirA> <dirB>` computes
Cohen's kappa for each sheet and compares the system's relevance labels and citations with the items both
annotators agreed on. For v1.1.0 this annotation has not been done yet; the sample is in `results/`.

## 5. Media screening

`node eval/media-eval.js <manifest.csv>` evaluates the heuristic media screening on labelled images
(`authentic` or `generated`) in four versions: original, re-encoded as JPEG, compressed as messaging apps do,
and as a screenshot. It reports the area under the ROC curve and the share of images above the threshold the
interface used before v1.1.0.

`results/media-controlled-test-*` holds the controlled test reported in the article: seven authentic
photographs from the public-domain sample images of scikit-image (`astronaut`, `coffee`, `rocket`, `chelsea`,
`immunohistochemistry`, `hubble_deep_field`, `retina`), all of which were scored above the threshold in all four
versions.

## 6. Results of v1.1.0

The runs reported in the article were made on 17 December 2026 through the deployed server, with
`gpt-4o-mini-2024-07-18`. Their files are in `results/`:

| File | Content |
|---|---|
| `v110-test-dataset.json` | Held-out test set: 120 claims (60 rated false, 60 misleading), with the agency's review, rating, reference label and topic |
| `v110-test-runs.jsonl` | One line per check (120 claims × 2 conditions): verdict, evidence level, retrieved items with their relevance labels, reasons with the sources they cite, times, tokens and service failures |
| `v110-test-metrics.json` | The metrics of section 3 |
| `v110-test-error-analysis.json` | `node eval/error-analysis.js v110-test`: label given to the claim's own review, citations, errors by type, agreement between agencies, use of the rating rule and attribution of the reasons (outlet, rating and date checked against the cited items) |
| `v110-test-annotation-sample.json`, `v110-test-annotation-key.json` | The 30-claim annotation sample and the system's labels for it |
| `v110-dev-*` | The same for the development set, checked again with v1.1.0 |
| `v110c-dev-metrics-before-final-fixes.json` | The development set before the last two fixes |

Main results on the test set:

| | Full | Blind |
|---|---|---|
| Accuracy (95% CI) | 75.0% (66.6–81.9%) | 57.5% (48.6–66.0%) |
| Coverage | 93.3% | 83.3% |
| Accuracy among answered claims | 80.4% | 69.0% |
| Macro-F1 | 0.78 | 0.63 |
| Accuracy with a fact-check of the same claim | 90.0% (90 claims) | 75.5% (49 claims) |
| Accuracy with only relevant news | 34.6% (26 claims) | 57.4% (54 claims) |
| Not verified for lack of relevant evidence | 4 claims | 15 claims |
| Claim's own review retrieved | 77 of 120 (64%) | removed |
| Reasons naming an outlet that matches a cited item | 244 of 245 | 208 of 209 |
| Reasons stating a fact-check's rating correctly | 58 of 58 | 20 of 20 |
| Reasons based on news whose dates match the cited items | 111 of 111 | 173 of 173 |
| Median time per check (90th percentile) | 8.3 s (9.7 s) | 8.3 s (9.7 s) |
| Mean cost per check at gpt-4o-mini prices | US$0.0008 | US$0.0008 |

The test set has no claim rated true (agencies seldom rate health rumours true), so it cannot show how often
true claims are called false. The attribution check compares only what a reason says about its sources with the
cited items; whether the content of each reason follows from its sources needs the human annotation of section 4,
which has not been done for v1.1.0.

## Live services

`npm run check:live` checks the real services with the keys in `.env` (language model, Fact Check Tools API,
Google News feed and one full check of a fixed claim) on a temporary server and database, and saves a report in
`results/`. With `ECOA_URL` and `ECOA_TOKEN` set, it checks a deployed server instead.

## Running against a server

The routes need an administrator account (`ADMIN_EMAILS`). With an API token of that account:

```bash
export ECOA_URL=https://your-server ECOA_TOKEN=<token>
node eval/run.js build v110
node eval/run.js run v110
node eval/run.js metrics v110
node eval/run.js annotation v110
```

The same routes are available under `/admin/eval/...` for a signed-in administrator.
