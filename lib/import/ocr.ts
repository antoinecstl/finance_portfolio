// Abstraction OCRProvider : extrait des transactions depuis un PDF ou une image en passant
// par un OCR document-aware (ici Mistral OCR). Contrat : un seul appel renvoie
// le ParseResult complet (transactions + notes + excerpt + format détecté).
//
// Pourquoi un provider distinct du LLMProvider :
// - Les PDF (souvent des scans / PDF-image) demandent un OCR, pas un LLM texte.
// - Mistral OCR avec document_annotation_format combine OCR + extraction
//   structurée en un seul appel, court-circuitant le pipeline pdfjs → LLM.
// - On garde l'abstraction (env OCR_PROVIDER) pour pouvoir brancher d'autres
//   moteurs OCR (Google Document AI, Azure Form Recognizer, etc.) sans toucher
//   au code métier.

import { z } from 'zod';
import { proposedTransactionSchema, importNoteSchema } from './types';
import type { ParseResult } from './types';
import { resolveImageMimeType } from './file-types';

export interface OCRDocumentOptions {
  sourceType: 'pdf' | 'image';
  filename?: string;
  contentType?: string;
}

export interface OCRProvider {
  readonly name: string;
  readonly model: string;
  extractDocument(buffer: Buffer, options: OCRDocumentOptions): Promise<ParseResult>;
}

// Schéma JSON envoyé en document_annotation_format. Mistral OCR applique le
// schéma directement pendant l'OCR — il n'y a pas de "system prompt" séparé,
// donc toute la guidance d'extraction tient dans les `description` de chaque
// champ. Strict mode : chaque clé de `properties` doit apparaître dans
// `required` (même contrainte qu'OpenAI structured outputs).
const OCR_EXTRACTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['transactions', 'notes'],
  properties: {
    transactions: {
      type: 'array',
      description:
        "Une entrée par ligne d'opération du tableau. Inclus TOUTES les lignes (achats, ventes, virements, dividendes, frais). Le solde n'est PAS une transaction. Si le tableau a 10 lignes d'opérations, renvoie 10 transactions.",
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'type',
          'amount',
          'fees',
          'description',
          'date',
          'stock_symbol',
          'isin',
          'security_name',
          'quantity',
          'price_per_unit',
          'currency',
          'target_amount',
          'target_currency',
        ],
        properties: {
          type: {
            type: 'string',
            enum: ['DEPOSIT', 'WITHDRAWAL', 'BUY', 'SELL', 'DIVIDEND', 'INTEREST', 'FEE', 'CONVERSION'],
            description:
              "ACHAT ACTION/TITRE → BUY. VENTE ACTION/TITRE → SELL. VIREMENT entrant → DEPOSIT, sortant → WITHDRAWAL. DIVIDENDE/COUPON → DIVIDEND. INTERETS → INTEREST. FRAIS DE COURTAGE / DROITS DE GARDE / COMMISSION → FEE. CONVERSION = échange explicite de devises (EUR→USD, EUR→USDC).",
          },
          amount: {
            type: 'number',
            description:
              "Montant absolu positif dans la devise NATIVE du document (champ currency). Ne convertis JAMAIS toi-même en EUR — préserve la devise telle qu'elle apparaît.",
          },
          fees: {
            type: 'number',
            description: "Frais associés dans la même devise que amount. 0 si non précisé. Si les frais sont indiqués dans une autre devise (ex: amount USDC, frais SOL), mets 0 et signale cette devise dans notes.",
          },
          description: {
            type: 'string',
            description:
              "Libellé original tronqué à 500 caractères. Conserve l'ISIN s'il figure sur la ligne.",
          },
          date: {
            type: ['string', 'null'],
            description:
              "Date au format ISO YYYY-MM-DD strict. Format européen DD/MM/YYYY ou DD-MM-YY par défaut si lisible ; ne le signale pas en note sauf ambiguïté réelle. Null si aucune date n'est lisible : n'en invente jamais.",
          },
          stock_symbol: {
            type: ['string', 'null'],
            description:
              "Pour BUY/SELL/DIVIDEND uniquement, et SEULEMENT si un ticker est écrit dans le document (ex: « EPA:ESE », colonne Symbole). Ne convertis jamais un ISIN ni un nom en ticker : renseigne isin et security_name, le système fait la correspondance. Null pour DEPOSIT/WITHDRAWAL/INTEREST/FEE/CONVERSION. Pour une paire devise↔stable type EURUSDC/USDEUR/USDCUSDT, mets type=CONVERSION et stock_symbol=null ; n'utilise jamais '-USD' comme ticker par défaut.",
          },
          isin: {
            type: ['string', 'null'],
            description: "Code ISIN du titre (12 caractères, ex: FR0000120073) s'il figure sur la ligne ou la suivante. Null sinon. Ne l'invente jamais.",
          },
          security_name: {
            type: ['string', 'null'],
            description: "Nom du titre tel qu'écrit dans le document (ex: « AIR LIQUIDE », « BNPP S&P500EUR ETF », « Bitcoin »), sans le mot d'opération (ACHAT, VENTE, COUPON). Null pour les opérations sans titre.",
          },
          quantity: {
            type: ['number', 'null'],
            description:
              "Pour BUY/SELL uniquement : nombre de titres. Si le relevé bancaire ne le précise pas, laisse null. Null sinon.",
          },
          price_per_unit: {
            type: ['number', 'null'],
            description:
              "Pour BUY/SELL uniquement : prix unitaire dans la devise native. Calcule (amount - fees) / quantity si quantity est connu, sinon null. Null pour les autres types.",
          },
          currency: {
            type: 'string',
            description:
              "Code devise du montant (3-10 majuscules, ex: EUR, USD, GBP, USDC, USDT). Préserve la devise NATIVE du document. Si non explicite, utilise EUR par défaut et signale-le dans notes.",
          },
          target_amount: {
            type: ['number', 'null'],
            description:
              "CONVERSION uniquement : montant crédité dans la devise cible (ex: si 1000 EUR donnent 1085 USDC, target_amount=1085). Null pour tous les autres types.",
          },
          target_currency: {
            type: ['string', 'null'],
            description:
              "CONVERSION uniquement : code devise cible (3-10 majuscules), différent de currency. Null pour tous les autres types.",
          },
        },
      },
    },
    notes: {
      type: 'array',
      description:
        "Remarques utiles uniquement : ISIN non reconnu, frais dans une autre devise que amount, ligne ambigüe ignorée, hypothèse réellement incertaine. Ne note pas une devise explicitement visible ni une date DD-MM-YY clairement convertible. row = numéro de ligne 0-based si pertinent, sinon null.",
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'message', 'row'],
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          row: { type: ['integer', 'null'] },
        },
      },
    },
  },
} as const;

const annotationOutputSchema = z.object({
  transactions: z.array(proposedTransactionSchema),
  notes: z.array(importNoteSchema),
});

interface MistralOCRPage {
  index: number;
  markdown?: string;
}

interface MistralOCRResponse {
  pages?: MistralOCRPage[];
  model?: string;
  document_annotation?: string;
  usage_info?: { pages_processed?: number; doc_size_bytes?: number };
}

const MAX_RATE_LIMIT_RETRIES = 2;
const OCR_TIMEOUT_MS = 120_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 10_000;

export class OCRRateLimitError extends Error {
  readonly retryAfterMs: number;
  // Corps de la réponse 429 du provider (ex: "Service tier capacity exceeded",
  // quota mensuel dépassé…) : indispensable pour distinguer une vraie limite
  // de débit d'un problème de compte. Uniquement loggué côté serveur.
  readonly providerDetail: string;

  constructor(retryAfterMs: number, providerDetail = '') {
    super(providerDetail ? `ocr_rate_limited: ${providerDetail}` : 'ocr_rate_limited');
    this.name = 'OCRRateLimitError';
    this.retryAfterMs = retryAfterMs;
    this.providerDetail = providerDetail;
  }
}

function describeRateLimitResponse(response: Response, body: string): string {
  const rateLimitHeaders = [...response.headers.entries()]
    .filter(([name]) => name.startsWith('x-ratelimit') || name === 'retry-after')
    .map(([name, value]) => `${name}=${value}`)
    .join(' ');
  return [body.trim().slice(0, 500), rateLimitHeaders].filter(Boolean).join(' | ');
}

function retryDelayMs(response: Response, retryIndex: number): number {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1_000, MAX_RETRY_DELAY_MS);
    }
    const retryDate = Date.parse(retryAfter);
    if (Number.isFinite(retryDate)) {
      return Math.min(Math.max(0, retryDate - Date.now()), MAX_RETRY_DELAY_MS);
    }
  }
  return Math.min(DEFAULT_RETRY_DELAY_MS * 2 ** retryIndex, MAX_RETRY_DELAY_MS);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MistralOCRProvider implements OCRProvider {
  readonly name = 'mistral';
  readonly model: string;
  private apiKey: string;
  private endpoint: string;

  constructor(apiKey: string, model: string, endpoint?: string) {
    this.apiKey = apiKey;
    this.model = model;
    this.endpoint = endpoint ?? 'https://api.mistral.ai/v1/ocr';
  }

  async extractDocument(buffer: Buffer, options: OCRDocumentOptions): Promise<ParseResult> {
    const mimeType = options.sourceType === 'pdf'
      ? 'application/pdf'
      : resolveImageMimeType(options.filename ?? 'upload.jpg', options.contentType);
    const dataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`;
    const requestBody = {
      model: this.model,
      document: options.sourceType === 'pdf'
        ? {
            type: 'document_url',
            document_url: dataUrl,
            document_name: options.filename ?? 'document.pdf',
          }
        : {
            type: 'image_url',
            image_url: dataUrl,
          },
      document_annotation_format: {
        type: 'json_schema',
        json_schema: {
          name: 'transaction_extraction',
          strict: true,
          schema: OCR_EXTRACTION_SCHEMA,
        },
      },
      include_image_base64: false,
    };

    let res: Response | undefined;
    let lastRetryDelay = DEFAULT_RETRY_DELAY_MS;
    let lastRateLimitDetail = '';
    for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
        // Appel borné : un fournisseur qui ne répond plus ne doit pas occuper la fonction.
        signal: AbortSignal.timeout(OCR_TIMEOUT_MS),
      });
      if (res.status !== 429) break;
      lastRetryDelay = retryDelayMs(res, attempt);
      lastRateLimitDetail = describeRateLimitResponse(res, await res.text().catch(() => ''));
      console.warn(`[ocr/mistral] 429 (tentative ${attempt + 1}/${MAX_RATE_LIMIT_RETRIES + 1}) ${lastRateLimitDetail}`);
      if (attempt < MAX_RATE_LIMIT_RETRIES) await wait(lastRetryDelay);
    }

    if (!res) throw new Error('mistral_ocr_no_response');
    if (res.status === 429) {
      throw new OCRRateLimitError(lastRetryDelay, lastRateLimitDetail);
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`mistral_ocr_${res.status}: ${errBody.slice(0, 500)}`);
    }

    const data = (await res.json()) as MistralOCRResponse;
    const markdown = (data.pages ?? [])
      .map((p) => p.markdown ?? '')
      .join('\n\n')
      .trim();
    const rawExcerpt = markdown.slice(0, 2000);
    const detectedFormat = `ocr:${data.model ?? this.model}`;

    if (!data.document_annotation) {
      // L'OCR a réussi mais aucune annotation structurée : on remonte un état
      // honnête (pas d'invention) avec le markdown pour audit.
      return {
        transactions: [],
        notes: [
          {
            code: 'OCR_NO_ANNOTATION',
            message:
              "Mistral OCR n'a renvoyé aucune annotation structurée. Vérifie que le document contient bien un tableau d'opérations.",
          },
        ],
        detectedFormat,
        rawExcerpt,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(data.document_annotation);
    } catch (err) {
      throw new Error(`mistral_ocr_invalid_json: ${(err as Error).message}`);
    }

    const validated = annotationOutputSchema.safeParse(parsed);
    if (!validated.success) {
      throw new Error(`mistral_ocr_schema_invalid: ${validated.error.message.slice(0, 300)}`);
    }

    return {
      transactions: validated.data.transactions,
      notes: validated.data.notes,
      detectedFormat,
      rawExcerpt,
    };
  }
}

let cached: OCRProvider | null = null;

export function getOCRProvider(): OCRProvider {
  if (cached) return cached;

  const provider = (process.env.OCR_PROVIDER ?? 'mistral').toLowerCase();
  if (provider === 'mistral') {
    const apiKey = process.env.MISTRAL_API_KEY;
    if (!apiKey) {
      throw new Error(
        "MISTRAL_API_KEY manquant : configure-le dans .env.local pour activer l'extraction PDF et image par OCR."
      );
    }
    const model = process.env.OCR_MODEL ?? 'mistral-ocr-latest';
    cached = new MistralOCRProvider(apiKey, model);
    return cached;
  }

  // Pour ajouter un autre moteur OCR (Google Document AI, Azure...), implémente
  // OCRProvider et branche-le sur la valeur correspondante de OCR_PROVIDER.
  throw new Error(`OCR_PROVIDER inconnu : "${provider}". Valeurs supportées : "mistral".`);
}

// Helper de tests : permet d'injecter un mock provider.
export function __setOCRProviderForTesting(p: OCRProvider | null): void {
  cached = p;
}
