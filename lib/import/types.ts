// Types et schémas Zod dédiés à la feature d'import.
// Le schéma final d'une transaction reste celui de lib/schemas.ts (source de vérité).
// Ces types décrivent le format intermédiaire entre extraction (parser/LLM) et validation finale.

import { z } from 'zod';
import { transactionTypeSchema } from '@/lib/schemas';

export type ImportSourceType = 'csv' | 'xlsx' | 'pdf' | 'image' | 'text';

// Transaction normalisée proposée par un parseur (déclaratif ou LLM), avant validation Zod stricte.
// Les champs sont volontairement permissifs : la conversion en CreateTransactionInput se fait
// au moment du commit (et c'est là qu'on rejette les lignes invalides).
//
// `currency` est optionnel : si absent, le commit utilisera la devise du compte.
// Pour CONVERSION : target_amount + target_currency obligatoires (validation au commit).
export const proposedTransactionSchema = z.object({
  type: transactionTypeSchema,
  amount: z.number().finite(),
  // Tolérant : une extraction imparfaite (frais ou quantité négatifs, date
  // absente) ne doit pas faire échouer tout le document. sanitizeRows corrige,
  // le commit revalide strictement (createTransactionSchema).
  fees: z.number().finite().optional().default(0),
  description: z.string().max(500).optional().default(''),
  date: z.string().nullable().transform((v) => v ?? ''), // YYYY-MM-DD attendu, '' = à saisir
  stock_symbol: z.string().nullable().optional(),
  quantity: z.number().finite().nullable().optional(),
  price_per_unit: z.number().finite().nullable().optional(),
  currency: z.string().regex(/^[A-Z]{3,10}$/).nullable().optional(),
  target_amount: z.number().finite().positive().nullable().optional(),
  target_currency: z.string().regex(/^[A-Z]{3,10}$/).nullable().optional(),
  // Identification du titre (lignes d'achat, de vente, de dividende) : ce que
  // porte le document, puis le résultat de lib/import/resolve-securities.ts.
  isin: z.string().nullable().transform((v) => (v ? v.trim().toUpperCase().slice(0, 12) : v)).optional(),
  security_name: z.string().nullable().transform((v) => (v ? v.trim().slice(0, 200) : v)).optional(),
  // verified : ISIN ou ticker confirmés ; to_review : déduit du libellé ;
  // unresolved : à choisir par l'utilisateur.
  symbol_check: z.enum(['verified', 'to_review', 'unresolved']).nullable().optional(),
});
export type ProposedTransaction = z.infer<typeof proposedTransactionSchema>;

export const importNoteSchema = z.object({
  code: z.string(),
  message: z.string(),
  row: z.number().int().nonnegative().nullable().optional(),
});
export type ImportNote = z.infer<typeof importNoteSchema>;

// Sortie d'un parseur (déclaratif ou LLM).
export interface ParseResult {
  transactions: ProposedTransaction[];
  detectedFormat: string;       // "boursorama" | "trade-republic" | "llm:gpt-4o-mini" | "manual"
  notes: ImportNote[];
  rawExcerpt: string;           // tronqué à ~2000 char pour audit
}

// Payload envoyé au LLM pour l'extraction. On garde le contexte minimum :
// - tabular : headers + lignes (chaque ligne = objet { header: value })
// - text    : raw text tronqué (texte collé). Les PDF et images passent par OCRProvider, pas par ici.
export interface LLMExtractionInput {
  kind: 'tabular' | 'text' | 'document';
  headers?: string[];
  rows?: Array<Record<string, string>>;
  text?: string;
  // kind='document' : PDF ou image envoyé tel quel à un modèle vision
  // (fallback quand l'OCR est indisponible).
  document?: { buffer: Buffer; mimeType: string; filename: string };
  hint?: string;                // ex: nom du fichier, indice broker
  // Devise par défaut du compte cible. Le LLM y retombe si la devise n'est
  // pas explicite dans le document. Sinon il préserve la devise native.
  accountCurrency?: string;
}

// Schémas pour les routes API.
export const parseRequestSchema = z.object({
  account_id: z.string().uuid('Compte invalide'),
});

// Nombre maximum de documents analysés puis validés ensemble (un job par document).
export const MAX_IMPORT_FILES = 5;

export const commitRequestSchema = z.object({
  import_job_id: z.string().uuid(),
  // Import de plusieurs documents : tous les jobs du lot (import_job_id compris).
  import_job_ids: z.array(z.string().uuid()).min(1).max(MAX_IMPORT_FILES).optional(),
  account_id: z.string().uuid(),
  transactions: z.array(proposedTransactionSchema).min(1).max(5000),
});
export type CommitRequest = z.infer<typeof commitRequestSchema>;
