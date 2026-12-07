# Import de transactions

Module responsable de l'extraction de transactions financières depuis des
fichiers utilisateur (CSV, XLSX, PDF, JPG, PNG, WebP) ou du texte collé, avec preview avant
écriture en base.

## Vue d'ensemble

L'import fonctionne en **deux étapes** distinctes pour ne jamais polluer la
table `transactions` avec des données mal extraites :

1. **`POST /api/import/parse`** — analyse l'upload, normalise les transactions,
   stocke un `import_jobs` avec `status='previewing'`. Aucune ligne dans
   `transactions`.
2. **`POST /api/import/commit`** — re-valide chaque ligne (potentiellement
   éditée par l'utilisateur), vérifie quotas et tickers, insère le lot
   atomiquement via le RPC `insert_transactions_batch`, marque le job
   `committed`.

```
Client                  /api/import/parse              Orchestrator           Provider
┌──────┐  upload  ┌────────────────────────┐  route  ┌─────────────┐ extract ┌─────────┐
│ form │─────────▶│ auth + Pro + rate limit│────────▶│ sourceType? │────────▶│ OCR/LLM │
└──────┘          │ + idempotency check    │         └─────────────┘         └─────────┘
                  └────────────────────────┘                │                      │
                                                            ▼                      ▼
                                                  ┌──────────────────┐    ParseResult
                                                  │ import_jobs      │    (transactions,
                                                  │ status=previewing│     notes, format)
                                                  └──────────────────┘
                                                            │
                                  preview + édition manuelle│
                                                            ▼
Client                  /api/import/commit
┌──────┐  validate ┌─────────────────────────────┐
│ form │──────────▶│ Zod strict + quota + tickers│──▶ insert_transactions_batch (RPC)
└──────┘           │ → import_jobs.status=       │     atomique, re-vérifie quotas
                   │   committed | failed        │
                   └─────────────────────────────┘
```

## Plusieurs documents

Un import peut réunir jusqu'à **5 documents** (`MAX_IMPORT_FILES`,
[types.ts](types.ts)), par exemple 5 relevés PDF ou captures :

- Le client ([ImportWizard](../../components/ImportWizard.tsx)) appelle
  `/api/import/parse` **une fois par document**, l'un après l'autre. Chaque
  requête reste sous la limite de taille des fonctions, et un document
  illisible n'empêche pas les autres d'être vérifiés. Chaque document a son
  `import_job` (et son idempotence).
- Les propositions sont fusionnées dans une seule vérification
  ([multi-file.ts](multi-file.ts)) : lignes dans l'ordre de sélection,
  remarques préfixées par le nom du document, doublons signalés aussi
  **entre documents** du lot.
- `/api/import/commit` reçoit `import_job_id` (job principal) et
  `import_job_ids` (tous les jobs du lot). Le lot est inséré en une seule
  transaction ; le RPC clôt le job principal avec le total inséré, la route
  clôt les autres jobs.
- Chaque document compte dans la limite de 20 analyses par heure (4 lots de 5 documents).

## Ce qui rend l'import fiable (v2, décembre 2026)

Constat en production : aucun CSV n'avait abouti (formats non reconnus), et la
moitié des PDF ou textes collés étaient abandonnés à l'aperçu (tickers devinés
par l'IA, dont des erreurs franches, dates inventées, lot entier bloqué par
une seule ligne). Quatre changements :

1. **Lecture sans IA des tableaux** : relevé d'activité Interactive Brokers
   ([ibkr.ts](ibkr.ts), CSV anglais ou français, sections Trades, Deposits &
   Withdrawals, Dividends, Withholding Tax, Fees, Interest, instruments), puis
   un lecteur de colonnes générique ([column-mapper.ts](column-mapper.ts)) qui
   reconnaît les en-têtes FR/EN/DE (date, type, ticker, ISIN, quantité, prix,
   montant, débit/crédit, frais, taxe, devise), retrouve la ligne d'en-tête
   sous des titres, déduit le type d'opération de son libellé ou du signe du
   montant, lit les paires crypto (BTCUSDT) et les unités collées (0.5BTC).
   Couvre l'export complet Trade Republic, les relevés bancaires, les fichiers
   tenus à la main et les historiques de trades crypto. L'IA n'est appelée que
   si moins de 70 % des lignes sont comprises.
2. **Titres résolus, pas devinés** ([resolve-securities.ts](resolve-securities.ts),
   [security-resolver.ts](security-resolver.ts)) : l'IA recopie l'ISIN et le
   nom ; le serveur cherche le titre par ISIN (clé de contrôle vérifiée), par
   ticker écrit (« EPA:ESE », « ESE FP ») vérifié par une cotation, sinon par
   le libellé développé (« ACH CPT BNPP S&P500EUR ETF » → « BNP Paribas Easy
   S&P 500 »). La cotation suit le compte (Paris d'abord pour un PEA, place
   d'origine pour un compte-titres, jamais le hors-cote). Chaque ligne porte
   `symbol_check` : `verified`, `to_review` (d'après le libellé) ou
   `unresolved`. Recherches gardées 30 jours (`market_data_cache`).
3. **Rien d'inventé** ([row-checks.ts](row-checks.ts)) : date illisible → à
   saisir (jamais 1970-01-01), montant = quantité × prix s'il manque, valeurs
   absolues, devises en majuscules. Le schéma intermédiaire est tolérant pour
   qu'une ligne imparfaite ne fasse pas échouer tout un document ; le commit
   revalide strictement.
4. **Aperçu corrigeable** : chaque ligne a une case « importer ». Les doublons
   sont écartés d'office, une ligne à corriger peut être écartée d'un clic
   (« Écarter les N lignes à corriger et importer le reste ») ; seules les
   lignes retenues sont envoyées au commit. Filtre « lignes à vérifier ».

## Sources et pipelines

L'orchestrateur ([orchestrator.ts](orchestrator.ts)) route chaque source vers
le pipeline le plus adapté :

| Source       | Pipeline                                          | Coût    |
| ------------ | ------------------------------------------------- | ------- |
| **PDF/images** | Mistral OCR (extraction structurée en 1 appel) → fallback LLM vision si l'OCR échoue | $$      |
| **CSV/XLSX** | Relevé IBKR → parseurs déclaratifs → lecteur de colonnes → fallback LLM si non reconnu | 0 ou $  |
| **Texte**    | LLM directement                                   | $       |

### PDF et images → Mistral OCR

Les PDF, photos et captures d’écran de relevés sont envoyés à
[`/v1/ocr`](ocr.ts) avec un `document_annotation_format` qui combine OCR et
extraction structurée en **un seul appel**. Pas de pipeline `pdfjs → LLM` :
- Le schéma JSON strict ([ocr.ts:28](ocr.ts#L28)) impose la forme de sortie.
- Toute la guidance d'extraction (mapping FR → types, conversion ISIN →
  ticker de marché, format de date) tient dans les `description` des champs car
  Mistral OCR n'a pas de "system prompt" séparé.
- La sortie est validée par Zod ([ocr.ts:112](ocr.ts#L112)) — si le schéma
  diverge, on remonte une erreur typée plutôt que d'invent des données.

### CSV/XLSX → cascade déclaratif puis LLM

1. **Parsing local** ([parsers.ts](parsers.ts)) : PapaParse (auto-détection
   du séparateur) ou ExcelJS (gestion des dates Excel et formules). Sortie :
   `TabularContent { headers, rows }`.
2. **Parseurs déclaratifs** ([declarative.ts](declarative.ts)) : signatures
   par broker (Boursorama, Trade Republic). Si les en-têtes matchent, on
   parse en local — **zéro coût LLM, déterministe**.
3. **Fallback LLM** ([llm.ts](llm.ts)) : si aucun parseur déclaratif ne
   reconnaît le format, on envoie headers + rows à OpenAI avec Structured
   Outputs strict.

### Texte collé → LLM

Pas de parsing local possible. Envoyé directement au LLM avec le système de
Structured Outputs.

## Idempotence

Chaque import calcule une `idempotency_key = SHA256(account_id + sourceType +
content)` ([orchestrator.ts:83](orchestrator.ts#L83)). La table `import_jobs`
a un index unique `(user_id, idempotency_key)` :

- Si un job avec la même clé existe en `status='committed'` → **409 Conflict**.
  Le fichier a déjà été importé, on refuse.
- Si le job existe en `previewing | failed | cancelled` → on le **remplace**
  (les lignes ne sont pas en base, donc on peut re-parser sans risque de
  doublon).

## Sécurité et garde-fous

| Garde-fou               | Implémentation                                       |
| ----------------------- | ---------------------------------------------------- |
| Auth                    | `supabase.auth.getUser()` sur les deux routes        |
| Pro requis              | `hasUserFeature('import_transactions')` → 402 sinon  |
| Rate limit              | 20 analyses/heure/user, une par document (appel OCR/LLM payant) |
| Saturation OCR          | 2 nouvelles tentatives avec backoff, puis erreur 429 explicite |
| Taille fichier          | 10 MB max (multipart) / 200 000 chars max (texte)    |
| Format autorisé         | CSV, XLSX, PDF, JPG, PNG, WebP → 415 sinon              |
| Appartenance compte     | Vérif `account.user_id === user.id` avant LLM        |
| Validation des lignes   | Zod strict côté `/commit` (`createTransactionSchema`) |
| Quotas plan             | Pré-check côté API + re-vérif atomique côté RPC      |
| Tickers inconnus        | `getStockQuotes` → 422 si symbole non reconnu  |
| Compatibilité compte    | Asset/account match (PEA ↔ actions UE, etc.)         |

## Configuration

Variables d'environnement (toutes optionnelles sauf les clés API) :

| Variable           | Défaut                | Rôle                                     |
| ------------------ | --------------------- | ---------------------------------------- |
| `LLM_PROVIDER`     | `openai`              | Provider LLM pour CSV/XLSX/texte         |
| `LLM_MODEL`        | `gpt-5.4-nano`        | Modèle OpenAI utilisé en fallback        |
| `OPENAI_API_KEY`   | —                     | **Requis** pour LLM_PROVIDER=openai      |
| `OCR_PROVIDER`     | `mistral`             | Provider OCR pour les PDF                |
| `OCR_MODEL`        | `mistral-ocr-latest`  | Modèle Mistral OCR                       |
| `MISTRAL_API_KEY`  | —                     | **Requis** pour OCR_PROVIDER=mistral     |

## Étendre

### Ajouter un broker (parseur déclaratif)

Un nouveau broker = pas d'appel LLM si le format est constant. Ajouter dans
[`declarative.ts`](declarative.ts) :

```ts
const monBroker: DeclarativeParser = {
  id: 'mon-broker',
  label: 'Mon Broker',
  matches: (headers) => hasAll(headers, ['date', 'libelle', 'isin']),
  parse: (content) => { /* renvoie { transactions, notes } */ },
};
// Puis l'ajouter à PARSERS = [boursorama, tradeRepublic, monBroker]
```

Si `matches()` retourne `true` mais que `parse()` ne sort aucune
transaction, on passe automatiquement au LLM (signature qui matche par
accident).

### Brancher un autre LLM

Implémenter `LLMProvider` ([llm.ts:16](llm.ts#L16)) puis le brancher dans
`getLLMProvider()` selon la valeur de `LLM_PROVIDER`. Aucun autre fichier
n'a besoin de changer — le reste du code consomme l'interface.

Idem pour OCR : implémenter `OCRProvider` ([ocr.ts:17](ocr.ts#L17)).

## Codes d'erreur

### `/api/import/parse`

| Status | `error`                | Quand                                     |
| ------ | ---------------------- | ----------------------------------------- |
| 400    | `invalid_payload`      | Body mal formé                            |
| 400    | `account_id_missing`   | Pas d'`account_id`                        |
| 400    | `text_missing`         | JSON sans `text`                          |
| 401    | `unauthorized`         | Pas de session                            |
| 402    | `pro_required`         | Compte non Pro                            |
| 403    | `invalid_account`      | Le compte n'appartient pas à l'utilisateur |
| 409    | `already_committed`    | Idempotency hit sur job déjà committé     |
| 413    | `file_too_large`       | > 10 MB                                   |
| 413    | `text_too_long`        | > 200 000 chars                           |
| 415    | `unsupported_format`   | Extension/MIME non reconnu                |
| 429    | `rate_limited`         | > 20 analyses / heure                     |
| 500    | `internal_error`       | Persist `import_jobs` échoué              |
| 502    | `extraction_failed`    | Pipeline OCR/LLM en erreur                |

### `/api/import/commit`

| Status | `error`                              | Quand                                           |
| ------ | ------------------------------------ | ----------------------------------------------- |
| 400    | `invalid_rows`                       | Une ligne échoue la re-validation Zod           |
| 400    | `account_mismatch`                   | account_id ≠ celui d'un job du lot              |
| 400    | `asset_account_mismatch`             | Ticker incompatible (ex: action US sur PEA)     |
| 401    | `unauthorized`                       | Pas de session                                  |
| 402    | `pro_required` / `limit_reached`     | Pro requis ou quota free-tier dépassé           |
| 403    | `invalid_account` /                  |                                                 |
|        | `account_does_not_support_positions` |                                                 |
| 404    | `job_not_found`                      | Un job du lot inexistant ou pas à l'utilisateur |
| 409    | `job_already_committed`              | Status ≠ previewing                             |
| 422    | `unknown_symbols`                    | Ticker non reconnu                              |
| 500    | `internal_error`                     | RPC en erreur (job marqué `failed`)             |

## Fichiers

| Fichier                                        | Rôle                                          |
| ---------------------------------------------- | --------------------------------------------- |
| [`types.ts`](types.ts)                         | Schémas Zod + types partagés                  |
| [`parsers.ts`](parsers.ts)                     | CSV (Papa) / XLSX (ExcelJS) / texte           |
| [`declarative.ts`](declarative.ts)             | Parseurs broker (zéro LLM)                    |
| [`llm.ts`](llm.ts)                             | Provider LLM (OpenAI Structured Outputs)      |
| [`ocr.ts`](ocr.ts)                             | Provider OCR (Mistral document_annotation)    |
| [`orchestrator.ts`](orchestrator.ts)           | Routing + idempotency key                     |
| [`multi-file.ts`](multi-file.ts)               | Sélection et fusion de plusieurs documents    |
| [`../../app/api/import/parse/route.ts`](../../app/api/import/parse/route.ts)   | Route /parse  |
| [`../../app/api/import/commit/route.ts`](../../app/api/import/commit/route.ts) | Route /commit |
