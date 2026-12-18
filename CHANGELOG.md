# Changelog

## 1.1.0 (December 2026)

Changes made in response to the peer review of the article on Ecoa Saúde.

### Checking

- Each retrieved fact-check and news item gets an identifier (F1–F8, N1–N12). A separate model call labels every
  item as same claim, related or irrelevant; only relevant items reach the verdict, and every reason lists the
  items that support it. Without relevant items, the answer is "not verified" and no verdict is requested.
- A verdict other than "not verified" that cites no relevant item is changed to "not verified"; the model's
  original answer is kept for research. Identifiers and labels written in other forms ("[F1]", "Mesma alegação")
  are recognised.
- The prompt no longer treats missing coverage as a warning sign: without relevant evidence the verdict is
  "not verified".
- The Fact Check Tools API is searched with both the short query and the claim itself, which finds more reviews
  of the same claim.
- When an agency checked the same claim, the verdict follows its rating: misleading, distorted, exaggerated or
  out-of-context ratings lead to "suspicious", not "probably false".
- For ambiguous messages, the proposed claim is the most likely reading of the message, never a comment on it.
- The confidence percentage was removed. The report describes the evidence instead (fact-check of this claim,
  fact-checks of similar claims, news only, insufficient evidence), shows the checked claim, cites the sources of
  each reason and lists only the items judged relevant, with the number of hidden items.
- Verdict labels use "probably": "PROVAVELMENTE FALSO" and "PROVAVELMENTE VERDADEIRO".
- Ambiguous messages trigger a clarification step before the search.
- Images and videos now get the full report (verdict, evidence and reasons), not only the media screening.
- A failure of the language model returns an error (HTTP 503 in the API) instead of an empty "not verified"
  verdict. Times, tokens, model and service failures are recorded for each check.

### Media screening

- The "AI-generated" label and percentage were removed from the interface and from the default API response.
  The interface shows the texture map with a note on what it does and does not show. Raw values are available
  with `MEDIA_SCREENING_RESEARCH=true`. The screening code moved to `lib/media-screening.js`.

### Privacy and research data

- Privacy notice (`/privacidade`) and consent at sign-up, with research use as a separate, optional choice;
  existing accounts are asked to accept the notice at the next sign-in (`/consentimento`,
  `POST /api/account/consent`).
- Research log `check_events` without message text, linked to a random identifier; anonymised export limited to
  people who agreed to research use.
- The history keeps one entry per message, with the first date and a repeat counter.
- The activity log no longer stores message text, truncates IP addresses and is deleted after 180 days; a
  one-time migration applies this to existing records. Account deletion also removes tokens and password-reset
  links and anonymises the activity log.

### Evaluation and checks

- Evaluation harness (`lib/evaluation.js`, `eval/`): claim set from Brazilian fact-checkers, full and blind
  conditions, metrics, annotation sample, agreement between annotators, and media evaluation on labelled images.
- Live-services check (`npm run check:live`, `/api/eval/live-check`).
- A claim set can be copied to a new tag (`fromTag`), to run the same claims again, and a new set can leave out
  the claims of earlier sets (`excludeTags`), to draw a held-out test set.
- Tests extended to the new behaviour (`npm test`). `/health` returns the version.
- Error analysis from the saved runs (`node eval/error-analysis.js <tag>`), including an automatic check of what
  each reason says about its sources (outlet, rating, date), and the results of the evaluation reported in the
  article (`eval/results/v110-*`).

### Fixed

- A failure of the news feed was not recorded when the query had four words or fewer.

## 1.0.1 (November 2026)

- Smoke test with simulated services, GitHub Actions workflow, `.env.example`, demo data and README in English
  and Portuguese.

## 1.0.0 (November 2026)

- First public release.
