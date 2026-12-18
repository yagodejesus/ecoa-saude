# Ecoa Saúde

[![CI](https://github.com/yagodejesus/ecoa-saude/actions/workflows/ci.yml/badge.svg)](https://github.com/yagodejesus/ecoa-saude/actions/workflows/ci.yml)

[English](#english) | [Português](#português)

## English

An open-source assistant for checking **health misinformation in Brazilian Portuguese**. A person sends a
message, a link, an image or a video. The system extracts the claim, looks for professional fact-checks and
news about it, and returns a verdict (likely false, suspicious, not verified or likely true) with a description
of the evidence found and reasons that cite their sources.

The server is a Node.js/Express application ([app.js](app.js), with the evaluation harness and the media
screening in [lib/](lib)) that serves the web interface and a REST API for the mobile app. The interface and the
prompts are in Brazilian Portuguese.

### How a check works

1. **Claim extraction.** A language model rewrites the message as one verifiable claim and a search query. If
   the message is ambiguous (a single word, a question with several readings), the person is asked to confirm
   or rewrite the claim before anything is searched.
2. **Retrieval.** The server searches the [Google Fact Check Tools API](https://developers.google.com/fact-check/tools/api)
   (ClaimReview records of fact-checking agencies, `pt-BR`) with both the query and the claim itself, and Google
   News (RSS, Brazil) with the query. For links, the page text is extracted with Cheerio.
3. **Relevance.** A second model call receives the claim and the first 8 fact-checks and 12 news items, each
   with an identifier (F1…F8, N1…N12), and labels every item as *same claim*, *related* or *irrelevant*. Items
   judged irrelevant, or left without a label, go no further. If no relevant item remains, the answer is *not
   verified* and no verdict is requested: missing coverage is not treated as evidence that a claim is false.
4. **Verdict.** A third call receives only the relevant items and writes a verdict and reasons; each reason lists
   the identifiers of the items that support it. When an agency checked the same claim, the verdict follows its
   rating (false → probably false; misleading, distorted, exaggerated or out of context → suspicious).
5. **Checks on the answer.** Citations to unknown items are dropped. A verdict other than *not verified* that
   cites no relevant item is changed to *not verified* (the model's original answer is kept for research).
5. **Report.** The interface shows the verdict, the claim that was checked, a description of the evidence
   instead of a confidence percentage (there is a fact-check of this claim; there are fact-checks of similar
   claims; there is only news on the subject; insufficient evidence), the reasons with their sources and only the items judged relevant
   (the number of hidden items is shown).

Images are checked through their caption and visible text (the model receives up to six images at low detail);
videos through the transcript of their audio (with [whisper.cpp](https://github.com/ggerganov/whisper.cpp)) and
a few frames.

**Media screening.** Earlier versions showed an "AI-generated" label and a percentage computed by 22 hand-made
image indicators. A controlled test found that these indicators give authentic photographs the highest score
([eval/README.md](eval/README.md#5-media-screening)), so since v1.1.0 the interface shows no label or score:
only a texture map, with a note that it does not show how an image was made, that an AI-made image is not
necessarily false and that an authentic photo can accompany a false claim. The raw values are returned by the
API only when `MEDIA_SCREENING_RESEARCH=true`, for evaluation.

### What is sent to the language model

- With OpenAI: the text of the message (or the text extracted from the link, up to 5,000 characters), up to six
  images at low detail, and the metadata of the retrieved evidence: for fact-checks, the claim checked, its
  author, the rating, the agency, the title and the date; for news, the headline, the outlet and the date. Full
  articles are not downloaded. No account data (name, e-mail) is sent. According to OpenAI's API data policy,
  API data is not used for training by default and may be kept for up to 30 days for abuse monitoring.
- With Ollama, everything stays on the server. The default model `gemma3` (4B parameters, 3.3 GB download)
  needs about 4 GB of memory with 4-bit quantization; `gemma3:12b` (8.1 GB) gives better answers on a machine
  with more memory. Ollama 0.6 or later is required.

### Privacy and research data

- Sign-up requires accepting the privacy notice (`/privacidade`); research use of anonymised records is a
  separate, optional choice. Accounts created before v1.1.0 are asked to accept the notice at the next sign-in.
- Each check writes a research record (`check_events`) **without the message text**: channel, input type,
  status, verdict, evidence level, number of items retrieved and judged relevant, whether the check repeated an
  earlier one, whether the guard changed the verdict, duration, model, tokens and service failures. Records are
  linked to a random identifier, not to the account, and only those of people who agreed to research use are
  exported for research (`/admin/exportar/pesquisa-anonima`).
- The history keeps one entry per message: checking the same text again updates the date and a repeat counter.
  People can delete entries or their whole account; deleting the account also deletes tokens and password-reset
  links and anonymises the activity log.
- The activity log stores no message text, keeps IP addresses truncated (/24 for IPv4, /48 for IPv6) and is
  deleted after `ACTIVITY_LOG_RETENTION_DAYS` (180 by default).

### Requirements

- Node.js **22.x**
- FFmpeg: bundled via `ffmpeg-static`; if unavailable, the app uses `ffmpeg` on the PATH
- Optional: Ollama, if you are not using OpenAI
- Optional: whisper.cpp, to transcribe video audio

### Running locally

```bash
git clone https://github.com/yagodejesus/ecoa-saude.git
cd ecoa-saude
npm install
```

Copy `.env.example` to `.env`, fill in the values (see below) and start the server:

```bash
npm start
```

Open `http://localhost:3000`. The SQLite database (`verifacts.db`) is created on first run.

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Server port |
| `NODE_ENV` | — | `production` in production (secure cookies and configuration warnings) |
| `APP_URL` | `http://localhost:PORT` | Public URL, used in password reset links |
| `SESSION_SECRET` | dev value | **Required in production.** Session secret |
| `DB_PATH` | `./verifacts.db` | SQLite database path |
| `ADMIN_EMAILS` | — | Comma-separated e-mails with access to `/admin` and to the evaluation routes |
| `CONTACT_EMAIL` | — | Contact address shown in the privacy notice |
| `OPENAI_API_KEY` | — | OpenAI key. Without it, the app uses Ollama |
| `OPENAI_MODEL` | `gpt-4o-mini` | OpenAI model |
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama address |
| `OLLAMA_MODEL` | `gemma3` | Ollama model |
| `GOOGLE_FACTCHECK_API_KEY` | — | Google Fact Check Tools API key |
| `FACTCHECK_API_URL` | Google endpoint | Fact Check Tools API address (the tests point it to a simulated service) |
| `NEWS_RSS_URL` | `https://news.google.com/rss/search` | News search address (the tests point it to a simulated feed) |
| `MAX_NEWS_ITEMS` | `15` | Maximum news items fetched per check (the model receives up to 12) |
| `MAX_SCRAPED_CHARS` | `5000` | Character limit extracted from a link |
| `MAX_VIDEO_FRAMES` | `6` | Maximum frames analyzed per video |
| `FRAME_INTERVAL_SECONDS` | `8` | Interval between extracted frames |
| `WHISPER_COMMAND` / `WHISPER_MODEL` | — | whisper.cpp executable and model |
| `MEDIA_SCREENING_RESEARCH` | `false` | `true` returns the raw media screening values in the API, for research |
| `ACTIVITY_LOG_RETENTION_DAYS` | `180` | Days the activity log is kept |
| `EVAL_PRICE_IN_PER_M` / `EVAL_PRICE_OUT_PER_M` | `0.15` / `0.60` | US$ per million tokens, used only to estimate costs in the evaluation |
| `TEMP_DIR` | `./tmp` | Folder for temporary files and uploads |
| `SMTP_HOST` / `SMTP_PORT` | — / `587` | SMTP server for password recovery e-mails |
| `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | — | SMTP credentials and sender |

Without SMTP, the password reset link is printed in the server log.

### Deploying to Railway

1. Create a service from this repository; the start command is `npm start`.
2. Set the environment variables, at least `NODE_ENV=production`, `SESSION_SECRET` and `APP_URL`.
3. Mount a **Volume** (for example at `/data`) and set `DB_PATH=/data/verifacts.db`. Without it, the database is
   wiped on every deploy.
4. Use `GET /health` as the health check (it returns the version).
5. After each deploy, run the live-services check (below) against the deployed server.

### Tests and checks

- `npm test` runs the automated tests ([test/](test)) against simulated versions of the language model, the
  Fact Check Tools API and the news feed: accounts and consent, text checks with source citations, relevance
  labels written in different forms, the guard against verdicts without relevant evidence, the clarification step, repeated checks, model failures, image
  checks without AI labels, the evaluation harness and the research log (which must not contain message text).
  No API keys or network access are needed; GitHub Actions runs them on every push.
- `npm run check:live` checks the real services with the keys in `.env` (model, Fact Check Tools API, news feed
  and one full check) on a temporary server and database, and saves a report in `eval/results/`. With
  `ECOA_URL` and `ECOA_TOKEN` (API token of an administrator) it checks a deployed server instead.

### Evaluation

[eval/README.md](eval/README.md) describes the evaluation reported in the article: a set of Portuguese health
claims rated by Brazilian fact-checkers, checked with and without the agency's own review among the evidence;
accuracy, coverage, macro-F1, results by topic and by evidence level, retrieval, automatic checks of the citations,
times, tokens and costs; and the materials for a human annotation of evidence relevance and source support
([eval/annotation-guide.md](eval/annotation-guide.md)), which has not been done yet. On 120 held-out claims, v1.1.0 matched the agencies'
rating for 75.0% of the claims (57.5% with the agency's review withheld); the per-claim outputs are in
[eval/results/](eval/results/) and the main results in [eval/README.md](eval/README.md#6-results-of-v110).

### Demo data

`npm run seed:demo` loads three synthetic reports ([examples/synthetic-reports.json](examples/synthetic-reports.json))
for a demo account, so the interface can be explored without API keys or personal data. Then run `npm start` and
sign in with `demo@example.org` / `ecoa-demo-2026`. The sources and links in these reports are fictional.

### Mobile API

Every route below, except the authentication ones, requires the `Authorization: Bearer <token>` header.

| Method | Route | Description |
| --- | --- | --- |
| `POST` | `/api/auth/register` | Creates an account (`email`, `password`, `acceptPrivacy: true`, optional `acceptResearch`) and returns a token |
| `POST` | `/api/auth/login` | Logs in and returns a token |
| `POST` | `/api/account/consent` | Records acceptance of the privacy notice (accounts created before v1.1.0) |
| `GET` | `/api/me` | Current user data |
| `POST` | `/api/verify` | Checks a text or link (`content`; `confirm: true` after a clarification request) |
| `POST` | `/api/verify/image` | Checks an image (multipart, `file` field, optional `caption`) |
| `POST` | `/api/verify/video` | Checks a video (multipart, `file` field) |
| `GET` | `/api/history` | Lists the history (with `firstCheckedAt` and `repeatCount`) |
| `GET` | `/api/history/:id/result` | Full result of a history item |
| `DELETE` | `/api/history/:id` | Removes a history item |
| `DELETE` | `/api/history` | Clears the history |
| `POST` | `/api/push/register` | Registers the device's push token (Expo) |
| `GET` | `/api/account` | Account data |
| `POST` | `/api/account/profile` | Updates the profile |
| `POST` | `/api/account/password` | Changes the password |
| `POST` | `/api/account/delete` | Deletes the account |

`/api/verify` answers `status: "needs_clarification"` with a suggested claim when the message is ambiguous, and
HTTP 503 when the language model fails (no verdict is produced in that case). The result has `verdict`,
`verdictLabel`, `evidence` (level and counts), `summary`, `reply`, `reasonsDetailed` (text and sources),
`factChecks` and `news` (with `id` and `relevance`), `downgraded` and `meta` (times, tokens, model and service
failures). `confidence` is always `null` since v1.1.0. Uploads accept images or videos only, up to 80 MB.

The evaluation routes (`/api/eval/*` and `/admin/eval/*`) are for administrators only; see
[eval/README.md](eval/README.md).

### Security

- Passwords hashed with bcrypt; sessions stored in SQLite with `httpOnly`, `sameSite=lax` cookies.
- Per-IP rate limiting on login, sign-up and password recovery.
- Password reset tokens expire after 1 hour and can only be used once.

### Limitations

Verdicts depend on what the two sources cover and on the language model; rumours that circulate locally are
often not covered, and the system then answers *not verified*. The relevance labels are given by the same model
that writes the verdict. The media screening is not validated and its results are not shown to users. Treat
the results as an aid to verification, not as proof.

The main server file is large (`app.js`, about 4,000 lines). This keeps deployment simple but couples its parts;
splitting it further into modules (retrieval, model router, storage and interface) is planned.

### How to cite

See [CITATION.cff](CITATION.cff) (GitHub shows it under "Cite this repository").

### License

Distributed under the MIT License. See [LICENSE](LICENSE.txt).

---

## Português

Assistente de código aberto para checar **desinformação em saúde em português do Brasil**. A pessoa envia uma
mensagem, um link, uma imagem ou um vídeo. O sistema extrai a alegação, procura checagens profissionais e
notícias sobre ela e devolve um veredito (provavelmente falso, suspeito, não verificado ou provavelmente
verdadeiro), com uma descrição das evidências encontradas e motivos que citam suas fontes.

O servidor é uma aplicação Node.js/Express ([app.js](app.js), com a avaliação e a triagem de mídia em
[lib/](lib)) que serve a interface web e uma API REST para o app mobile.

### Como funciona uma checagem

1. **Extração da alegação.** Um modelo de linguagem reescreve a mensagem como uma alegação verificável e uma
   consulta de busca. Se a mensagem for ambígua (uma palavra solta, uma pergunta com várias leituras), a pessoa
   confirma ou reescreve a alegação antes da busca.
2. **Busca.** O servidor consulta a [Google Fact Check Tools API](https://developers.google.com/fact-check/tools/api)
   (registros ClaimReview das agências de checagem, `pt-BR`) com a consulta e com a própria alegação, e o Google
   Notícias (RSS, Brasil) com a consulta. Em links, o texto da página é extraído com Cheerio.
3. **Relevância.** Uma segunda chamada ao modelo recebe a alegação e as 8 primeiras checagens e 12 notícias, cada
   uma com um identificador (F1…F8, N1…N12), e classifica cada item como *mesma alegação*, *relacionada* ou
   *irrelevante*. Itens irrelevantes, ou sem rótulo, não seguem adiante. Se nenhum item relevante sobrar, a
   resposta é *não verificado* e nenhum veredito é pedido: a falta de cobertura não é tratada como evidência de
   que a alegação seja falsa.
4. **Veredito.** Uma terceira chamada recebe só os itens relevantes e escreve o veredito e os motivos; cada motivo
   lista os identificadores dos itens que o sustentam. Quando uma agência checou a mesma alegação, o veredito
   segue a classificação dela (falso → provavelmente falso; enganoso, distorcido, exagerado ou sem contexto →
   suspeito).
5. **Verificações da resposta.** Citações a itens desconhecidos são descartadas. Um veredito diferente de *não
   verificado* que não cite nenhum item relevante vira *não verificado* (a resposta original do modelo fica
   guardada para pesquisa).
5. **Relatório.** A interface mostra o veredito, a alegação verificada, uma descrição das evidências no lugar de
   um percentual de confiança ("Há checagem desta alegação", "Há checagens de alegações parecidas", "Há só
   notícias sobre o tema" ou "Evidência insuficiente"), os motivos com suas fontes e só os itens considerados relevantes (com o número de
   itens ocultos).

Imagens são checadas pela legenda e pelo texto visível (o modelo recebe até seis imagens em baixa resolução);
vídeos, pela transcrição do áudio (com o [whisper.cpp](https://github.com/ggerganov/whisper.cpp)) e por alguns
quadros.

**Triagem de mídia.** Versões anteriores mostravam um rótulo "gerada por IA" e um percentual calculados por 22
indicadores de imagem feitos à mão. Um teste controlado mostrou que esses indicadores dão a fotografias
autênticas o escore máximo ([eval/README.md](eval/README.md#5-media-screening)); por isso, desde a v1.1.0 a
interface não mostra rótulo nem escore, só um mapa de textura, com o aviso de que ele não mostra como a imagem
foi feita, de que uma imagem feita por IA não é necessariamente falsa e de que uma foto autêntica pode
acompanhar uma alegação falsa. Os valores brutos só aparecem na API com `MEDIA_SCREENING_RESEARCH=true`, para
avaliação.

### O que é enviado ao modelo de linguagem

- Com a OpenAI: o texto da mensagem (ou o texto extraído do link, até 5.000 caracteres), até seis imagens em
  baixa resolução e os metadados das evidências encontradas: nas checagens, a alegação checada, o autor, a
  classificação, a agência, o título e a data; nas notícias, a manchete, o veículo e a data. Os artigos completos
  não são baixados. Nenhum dado da conta (nome, e-mail) é enviado. Pela política de dados da API da OpenAI, os
  dados da API não são usados para treinamento por padrão e podem ser guardados por até 30 dias para
  monitoramento de abuso.
- Com o Ollama, tudo fica no servidor. O modelo padrão `gemma3` (4B parâmetros, download de 3,3 GB) precisa de
  cerca de 4 GB de memória com quantização de 4 bits; o `gemma3:12b` (8,1 GB) dá respostas melhores numa máquina
  com mais memória. É preciso o Ollama 0.6 ou mais recente.

### Privacidade e dados de pesquisa

- O cadastro exige aceitar o aviso de privacidade (`/privacidade`); o uso dos registros anonimizados em pesquisa
  é uma escolha separada e opcional. Contas criadas antes da v1.1.0 aceitam o aviso no próximo acesso.
- Cada checagem gera um registro de pesquisa (`check_events`) **sem o texto da mensagem**: canal, tipo de
  entrada, status, veredito, nível de evidência, número de itens encontrados e considerados relevantes, se a
  checagem repetiu uma anterior, se a verificação mudou o veredito, duração, modelo, tokens e falhas de serviço.
  Os registros são ligados a um identificador aleatório, não à conta, e só os de quem aceitou o uso em pesquisa
  são exportados para pesquisa (`/admin/exportar/pesquisa-anonima`).
- O histórico guarda uma entrada por mensagem: checar de novo o mesmo texto atualiza a data e um contador de
  repetições. A pessoa pode apagar entradas ou a conta inteira; a exclusão da conta apaga também tokens e links de
  redefinição de senha e anonimiza o log de atividades.
- O log de atividades não guarda texto de mensagens, guarda o IP truncado (/24 no IPv4, /48 no IPv6) e é apagado
  depois de `ACTIVITY_LOG_RETENTION_DAYS` (180 por padrão).

### Requisitos

- Node.js **22.x**
- FFmpeg: já incluído via `ffmpeg-static`; se não estiver disponível, o app usa o `ffmpeg` do PATH
- Opcional: Ollama, se não for usar a OpenAI
- Opcional: whisper.cpp, para transcrever o áudio dos vídeos

### Como rodar localmente

```bash
git clone https://github.com/yagodejesus/ecoa-saude.git
cd ecoa-saude
npm install
```

Copie o `.env.example` para `.env`, preencha os valores (a tabela de variáveis está na seção em inglês) e inicie
o servidor com `npm start`. Acesse `http://localhost:3000`; o banco SQLite (`verifacts.db`) é criado na primeira
execução.

### Deploy no Railway

1. Crie um serviço a partir deste repositório; o comando de start é `npm start`.
2. Defina as variáveis de ambiente, no mínimo `NODE_ENV=production`, `SESSION_SECRET` e `APP_URL`.
3. Monte um **Volume** (por exemplo em `/data`) e defina `DB_PATH=/data/verifacts.db`. Sem isso, o banco é
   apagado a cada deploy.
4. Use `GET /health` como health check (ele informa a versão).
5. Depois de cada deploy, rode a verificação dos serviços reais (abaixo) no servidor publicado.

### Testes e verificações

- `npm test` roda os testes automáticos ([test/](test)) com versões simuladas do modelo de linguagem, da Fact
  Check Tools API e do feed de notícias. Não precisa de chaves nem de internet; o GitHub Actions os executa a
  cada push.
- `npm run check:live` verifica os serviços reais com as chaves do `.env` (modelo, Fact Check Tools API, feed de
  notícias e uma checagem completa) num servidor e banco temporários, e salva um relatório em `eval/results/`.
  Com `ECOA_URL` e `ECOA_TOKEN` (token de API de um administrador), verifica um servidor publicado.

### Avaliação

O [eval/README.md](eval/README.md) descreve a avaliação relatada no artigo, e o
[eval/annotation-guide.md](eval/annotation-guide.md) traz o guia de anotação. Em 120 alegações reservadas para
teste, a v1.1.0 coincidiu com a classificação das agências em 75,0% delas (57,5% sem a checagem da própria
agência entre as evidências); os resultados por alegação estão em [eval/results/](eval/results/).

### Dados de demonstração

`npm run seed:demo` carrega três relatórios sintéticos para uma conta de demonstração. Depois rode `npm start` e
entre com `demo@example.org` / `ecoa-demo-2026`. As fontes e os links desses relatórios são fictícios.

### API mobile

As rotas e os campos estão na seção em inglês. Todas as rotas, exceto as de autenticação, exigem o header
`Authorization: Bearer <token>`.

### Limitações

Os vereditos dependem do que as duas fontes cobrem e do modelo de linguagem; boatos que circulam localmente
muitas vezes não têm cobertura, e o sistema responde *não verificado*. A relevância de cada item é dada pelo
mesmo modelo que escreve o veredito. A triagem de mídia não foi validada e seus resultados não são mostrados.
Use os resultados como apoio à verificação, não como prova.

### Como citar

Veja o [CITATION.cff](CITATION.cff) (o GitHub mostra em "Cite this repository").

### Licença

Distribuído sob a licença MIT. Veja [LICENSE](LICENSE.txt).
