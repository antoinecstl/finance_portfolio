'use client';

import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import { PageContainer, PageHeader } from './app-shell/PageLayout';
import { Upload, FileText, ClipboardPaste, Loader2, CheckCircle2, AlertTriangle, Trash2, Info, Search, Copy, X, Filter } from 'lucide-react';
import { useAccounts, useStockSearch, useTransactions } from '@/lib/hooks';
import type { ProposedTransaction, ImportNote } from '@/lib/import/types';
import type { Transaction, TransactionType } from '@/lib/types';
import { accountSupportsPositions, accountTypeAllowsAsset, assetAccountMismatchMessage, formatCurrency, formatDate, isCryptoSymbol } from '@/lib/utils';
import { getApiErrorMessage } from '@/lib/api-errors';
import { PLANS } from '@/lib/plans';
import { useSubscription } from '@/lib/subscription-client';
import { findDuplicateTransaction } from '@/lib/transaction-duplicates';
import { buildImportCashPreview } from '@/lib/import/cash-preview';
import {
  MAX_IMPORT_FILES,
  addImportFiles,
  describeRejectedFiles,
  findInBatchDuplicates,
  mergeParsedDocuments,
  type ParsedImportDocument,
} from '@/lib/import/multi-file';

type Step = 'upload' | 'preview' | 'done';

const TX_TYPES: Array<{ value: TransactionType; label: string }> = [
  { value: 'DEPOSIT', label: 'Dépôt' },
  { value: 'WITHDRAWAL', label: 'Retrait' },
  { value: 'BUY', label: 'Achat' },
  { value: 'SELL', label: 'Vente' },
  { value: 'DIVIDEND', label: 'Dividende' },
  { value: 'INTEREST', label: 'Intérêts' },
  { value: 'FEE', label: 'Frais' },
  { value: 'CONVERSION', label: 'Conversion' },
];

function buildSymbolSearchHint(description?: string): string {
  if (!description) return '';
  return description
    .replace(/\b(achat|vente|dividende|coupon|frais|courtage|buy|sell|dividend|fee)\b/gi, ' ')
    .replace(/[0-9.,;:()[\]\-_/+]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

function formatSignedCurrency(amount: number, currency: string): string {
  const sign = amount > 0 ? '+' : amount < 0 ? '-' : '';
  return `${sign}${formatCurrency(Math.abs(amount), currency)}`;
}

type TickerStatus = 'valid' | 'invalid' | 'pending' | 'unknown' | 'mismatch';

// Message d'erreur d'un appel à /api/import/parse. `stop` : inutile d'analyser
// les documents suivants (offre Pro requise, limite d'imports atteinte).
function parseErrorMessage(status: number, data: { error?: string; message?: string }): { message: string; stop: boolean } {
  if (status === 402) return { message: data.message ?? 'L\'import de transactions est réservé à l’offre Pro.', stop: true };
  if (status === 429) {
    return data.error === 'ocr_rate_limited'
      ? { message: data.message ?? 'Le service d\'analyse est momentanément saturé. Réessayez dans quelques instants.', stop: true }
      : { message: data.message ?? 'Trop d\'imports récents. Réessayez dans une heure.', stop: true };
  }
  if (status === 413) return { message: 'Fichier trop volumineux (max 10 MB).', stop: false };
  if (status === 415) return { message: 'Format non supporté. Formats acceptés : CSV, XLSX, PDF, JPG, PNG, WebP ou texte collé.', stop: false };
  if (status === 409) return { message: data.message ?? 'Ce fichier a déjà été importé.', stop: false };
  return { message: getApiErrorMessage(data, 'Erreur lors de l\'analyse.', status), stop: false };
}

function ImportSymbolCell({
  value,
  description,
  disabled,
  status,
  isCryptoAccount,
  onChange,
}: {
  value: string | null | undefined;
  description?: string;
  disabled: boolean;
  status: TickerStatus;
  isCryptoAccount: boolean;
  onChange: (symbol: string | null) => void;
}) {
  const [showDropdown, setShowDropdown] = useState(false);
  const { results, loading, search } = useStockSearch();
  const query = value ?? '';
  const hint = useMemo(() => buildSymbolSearchHint(description), [description]);
  const inputBorder =
    status === 'invalid' || status === 'mismatch'
      ? 'border-red-400 dark:border-red-500'
      : 'border-zinc-200 dark:border-zinc-700';
  const filteredResults = useMemo(
    () => results.filter((r) => (isCryptoAccount ? isCryptoSymbol(r.symbol) : !isCryptoSymbol(r.symbol))),
    [results, isCryptoAccount]
  );

  useEffect(() => {
    if (!showDropdown || disabled) return;

    const searchTerm = query.trim() || hint;
    if (searchTerm.length < 2) return;

    const timer = setTimeout(() => search(searchTerm), 250);
    return () => clearTimeout(timer);
  }, [disabled, hint, query, search, showDropdown]);

  const canShowSuggestions = showDropdown && !disabled && (loading || results.length > 0 || query.trim().length >= 2 || hint.length >= 2);

  return (
    <div
      className="relative"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setShowDropdown(false);
        }
      }}
    >
      <Search className="absolute left-1.5 top-[0.55rem] sm:top-[0.65rem] h-3.5 w-3.5 sm:h-4 sm:w-4 text-zinc-400 pointer-events-none" />
      <input
        type="text"
        value={query}
        onChange={(e) => {
          const next = e.target.value.toUpperCase();
          setShowDropdown(true);
          onChange(next || null);
        }}
        onFocus={() => setShowDropdown(true)}
        disabled={disabled}
        placeholder={disabled ? '-' : 'Symbole ou nom'}
        className={`w-36 sm:w-44 pl-6 sm:pl-7 pr-2 py-1 sm:py-1.5 text-xs sm:text-sm border rounded bg-white dark:bg-zinc-800 disabled:opacity-40 ${inputBorder}`}
      />
      {!disabled && status === 'invalid' && (
        <p className="mt-1 text-[10px] text-red-600 dark:text-red-400">
          Ticker introuvable — choisissez-en un dans la liste.
        </p>
      )}
      {!disabled && status === 'mismatch' && (
        <p className="mt-1 text-[10px] text-red-600 dark:text-red-400">
          {isCryptoAccount
            ? 'Symbole non-crypto interdit sur un compte Crypto.'
            : 'Symbole crypto interdit sur ce type de compte.'}
        </p>
      )}
      {!disabled && status === 'pending' && query.trim().length > 0 && (
        <p className="mt-1 text-[10px] text-zinc-500 dark:text-zinc-400 inline-flex items-center gap-1">
          <Loader2 className="h-2.5 w-2.5 animate-spin" /> Vérification…
        </p>
      )}

      {canShowSuggestions && (
        <div className="absolute z-30 left-0 top-full mt-1 w-72 sm:w-80 bg-white dark:bg-zinc-800 rounded-lg shadow-lg border border-zinc-200 dark:border-zinc-700 max-h-56 sm:max-h-72 overflow-y-auto">
          {!query.trim() && hint.length >= 2 && (
            <div className="px-3 py-1.5 text-[11px] text-zinc-500 dark:text-zinc-400 border-b border-zinc-100 dark:border-zinc-700">
              Suggestions depuis le libelle
            </div>
          )}

          {loading && (
            <div className="px-3 py-2 text-xs text-zinc-500 dark:text-zinc-400 inline-flex items-center gap-2">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Recherche...
            </div>
          )}

          {!loading && filteredResults.map((result) => (
            <button
              key={`${result.symbol}-${result.exchange}`}
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const next = result.symbol.toUpperCase();
                onChange(next);
                setShowDropdown(false);
              }}
              className="w-full text-left px-3 py-2 hover:bg-zinc-100 dark:hover:bg-zinc-700 border-b border-zinc-100 dark:border-zinc-700 last:border-0"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-xs text-zinc-900 dark:text-zinc-100">{result.symbol}</span>
                {result.exchange && <span className="text-[10px] text-zinc-400">{result.exchange}</span>}
              </div>
              <div className="text-[11px] text-zinc-500 truncate">{result.name}</div>
            </button>
          ))}

          {!loading && filteredResults.length === 0 && (
            <div className="px-3 py-2 text-xs text-zinc-500 dark:text-zinc-400">
              {isCryptoAccount ? 'Aucune crypto trouvée' : 'Aucun ticker trouvé'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// Le wizard tient en local (pas de persist Zustand/Redux) : la state vit le temps
// de la session UI. Recharger la page = repartir de zéro, c'est volontaire.
// `offered` : import offert du plan Free (un seul lot validé, multi-documents possible).
export function ImportWizard({ offered = false }: { offered?: boolean }) {
  const { consumeOfferedImport } = useSubscription();
  const { accounts, loading: accountsLoading } = useAccounts();
  const [step, setStep] = useState<Step>('upload');
  const [accountId, setAccountId] = useState('');
  // Transactions existantes du compte cible : alimentent la détection de
  // doublons lors du preview. Filtré côté hook par accountId pour éviter
  // de charger l'historique d'autres comptes.
  const { transactions: existingTxs, loading: existingTxsLoading } = useTransactions(accountId || undefined);
  const [mode, setMode] = useState<'file' | 'text'>('file');
  const [files, setFiles] = useState<File[]>([]);
  const [fileNotice, setFileNotice] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  // Analyse en cours : document n sur total.
  const [progress, setProgress] = useState<{ current: number; total: number; name: string } | null>(null);
  const [pastedText, setPastedText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Un job d'import par document analysé ; le premier porte le lot au commit.
  const [jobIds, setJobIds] = useState<string[]>([]);
  const [rows, setRows] = useState<ProposedTransaction[]>([]);
  // Document d'origine de chaque ligne (affiché quand plusieurs documents).
  const [rowSources, setRowSources] = useState<string[]>([]);
  // Documents qui n'ont pas pu être analysés alors que d'autres l'ont été.
  const [failedDocuments, setFailedDocuments] = useState<Array<{ name: string; message: string }>>([]);
  const [notes, setNotes] = useState<ImportNote[]>([]);
  const [committedSummary, setCommittedSummary] = useState<{ inserted: number; total: number } | null>(null);
  // Statut de vérification par ticker (uppercase). 'pending' = vérification
  // en cours, 'valid' = résolu via /api/stocks/quotes, 'invalid' = pas de
  // cours retourné. Une ligne BUY/SELL/DIVIDEND avec un ticker non-'valid'
  // est marquée invalide (interdit le commit tant que l'utilisateur n'en a
  // pas sélectionné un dans la liste).
  // Identifiant stable de chaque ligne (les suppressions décalent les index) et
  // choix explicite « importer / écarter » ; sans choix, un doublon est écarté.
  const [rowIds, setRowIds] = useState<number[]>([]);
  const [inclusion, setInclusion] = useState<Map<number, boolean>>(new Map());
  const [onlyIssues, setOnlyIssues] = useState(false);
  const nextRowId = useRef(0);
  const [tickerStatus, setTickerStatus] = useState<Map<string, 'valid' | 'invalid' | 'pending'>>(
    new Map()
  );

  // Compte sélectionné par défaut : le premier compte trouvé.
  useEffect(() => {
    if (!accountId && accounts.length > 0) setAccountId(accounts[0].id);
  }, [accounts, accountId]);

  const selectedAccount = useMemo(
    () => accounts.find((a) => a.id === accountId),
    [accounts, accountId]
  );
  const accountAcceptsPositions = selectedAccount ? accountSupportsPositions(selectedAccount) : false;

  // Vérifie un lot de tickers via /api/stocks/quotes.
  // Marque comme 'pending' immédiatement, puis 'valid'/'invalid' selon réponse.
  const verifyTickers = useCallback(async (symbols: string[]) => {
    const cleaned = Array.from(
      new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))
    );
    if (cleaned.length === 0) return;

    setTickerStatus((prev) => {
      const next = new Map(prev);
      for (const s of cleaned) {
        if (next.get(s) !== 'valid') next.set(s, 'pending');
      }
      return next;
    });

    try {
      const res = await fetch(`/api/stocks/quotes?symbols=${cleaned.map(encodeURIComponent).join(',')}`);
      if (!res.ok) {
        // Sur erreur réseau / serveur, on ne bloque pas l'utilisateur :
        // on enlève le 'pending' (les tickers redeviennent inconnus).
        setTickerStatus((prev) => {
          const next = new Map(prev);
          for (const s of cleaned) {
            if (next.get(s) === 'pending') next.delete(s);
          }
          return next;
        });
        return;
      }
      const data = await res.json();
      const returned = new Set<string>(
        ((data.quotes ?? []) as Array<{ symbol: string }>).map((q) => q.symbol.toUpperCase())
      );
      setTickerStatus((prev) => {
        const next = new Map(prev);
        for (const s of cleaned) {
          next.set(s, returned.has(s) ? 'valid' : 'invalid');
        }
        return next;
      });
    } catch {
      setTickerStatus((prev) => {
        const next = new Map(prev);
        for (const s of cleaned) {
          if (next.get(s) === 'pending') next.delete(s);
        }
        return next;
      });
    }
  }, []);

  // Auto-vérifie tout ticker des rows qui n'a pas encore de statut connu.
  // Debounced pour éviter un appel API à chaque keystroke quand l'utilisateur
  // tape un symbole à la main. Les tickers déjà 'valid'/'invalid'/'pending'
  // ne sont pas re-vérifiés.
  useEffect(() => {
    if (rows.length === 0) return;
    const handle = setTimeout(() => {
      const toVerify: string[] = [];
      for (const r of rows) {
        if (r.type !== 'BUY' && r.type !== 'SELL' && r.type !== 'DIVIDEND') continue;
        if (!r.stock_symbol) continue;
        const sym = r.stock_symbol.toUpperCase();
        if (!tickerStatus.has(sym)) toVerify.push(sym);
      }
      if (toVerify.length > 0) verifyTickers(toVerify);
    }, 400);
    return () => clearTimeout(handle);
  }, [rows, tickerStatus, verifyTickers]);

  function addFiles(picked: FileList | null) {
    if (!picked || picked.length === 0) return;
    const { files: next, rejected } = addImportFiles(files, Array.from(picked));
    setFiles(next);
    setFileNotice(describeRejectedFiles(rejected));
    setError(null);
  }

  function removeFile(index: number) {
    setFiles((prev) => prev.filter((_, i) => i !== index));
    setFileNotice(null);
  }

  function showPreview(documents: ParsedImportDocument[], ids: string[]) {
    const merged = mergeParsedDocuments(documents);
    setJobIds(ids);
    setRows(merged.rows);
    setRowSources(merged.rowSources);
    setRowIds(merged.rows.map(() => nextRowId.current++));
    setInclusion(new Map());
    setOnlyIssues(false);
    setNotes(merged.notes);
    setTickerStatus(new Map());
    setStep('preview');
    // Vérification immédiate (sans attendre le debounce de l'effet) des
    // tickers extraits par le LLM pour BUY/SELL/DIVIDEND.
    const extracted = merged.rows
      .filter((r) => r.type === 'BUY' || r.type === 'SELL' || r.type === 'DIVIDEND')
      .map((r) => r.stock_symbol)
      .filter((s): s is string => Boolean(s));
    if (extracted.length > 0) verifyTickers(extracted);
  }

  async function handleParse() {
    setError(null);
    setFailedDocuments([]);
    if (!accountId) {
      setError('Sélectionnez un compte');
      return;
    }
    if (mode === 'file' && files.length === 0) {
      setError('Sélectionnez au moins un fichier');
      return;
    }
    if (mode === 'text' && pastedText.trim().length < 20) {
      setError('Collez au moins quelques lignes de transactions');
      return;
    }

    setSubmitting(true);
    try {
      if (mode === 'text') {
        const res = await fetch('/api/import/parse', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ account_id: accountId, text: pastedText }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setError(parseErrorMessage(res.status, data).message);
          return;
        }
        showPreview([{ filename: 'Texte collé', transactions: data.transactions ?? [], notes: data.notes ?? [] }], [data.import_job_id]);
        return;
      }

      // Un appel par document : chaque requête reste sous la limite de taille
      // des fonctions, et un document illisible n'empêche pas les autres.
      const documents: ParsedImportDocument[] = [];
      const ids: string[] = [];
      const failures: Array<{ name: string; message: string }> = [];
      let stopMessage: string | null = null;
      for (let i = 0; i < files.length; i++) {
        const current = files[i];
        setProgress({ current: i + 1, total: files.length, name: current.name });
        const fd = new FormData();
        fd.append('account_id', accountId);
        fd.append('file', current);
        let res: Response;
        try {
          res = await fetch('/api/import/parse', { method: 'POST', body: fd });
        } catch (err) {
          failures.push({ name: current.name, message: err instanceof Error ? err.message : 'Erreur réseau' });
          continue;
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const { message, stop } = parseErrorMessage(res.status, data);
          failures.push({ name: current.name, message });
          if (stop) {
            stopMessage = message;
            files.slice(i + 1).forEach((rest) => failures.push({ name: rest.name, message: 'Non analysé.' }));
            break;
          }
          continue;
        }
        // Le même job peut revenir si un document identique a été choisi deux fois.
        if (ids.includes(data.import_job_id)) continue;
        ids.push(data.import_job_id);
        documents.push({ filename: current.name, transactions: data.transactions ?? [], notes: data.notes ?? [] });
      }

      if (documents.length === 0) {
        setError(
          stopMessage
            ?? (failures.length === 1 ? failures[0].message : failures.map((f) => `${f.name} : ${f.message}`).join(' · '))
        );
        return;
      }
      setFailedDocuments(failures);
      showPreview(documents, ids);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur réseau');
    } finally {
      setProgress(null);
      setSubmitting(false);
    }
  }

  function updateRow(idx: number, patch: Partial<ProposedTransaction>) {
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  }
  function removeRow(idx: number) {
    setRows((prev) => prev.filter((_, i) => i !== idx));
    setRowSources((prev) => prev.filter((_, i) => i !== idx));
    setRowIds((prev) => prev.filter((_, i) => i !== idx));
  }
  function setIncluded(indexes: number[], value: boolean) {
    setInclusion((prev) => {
      const next = new Map(prev);
      for (const i of indexes) if (rowIds[i] !== undefined) next.set(rowIds[i], value);
      return next;
    });
  }

  function resetImport() {
    setStep('upload');
    setRows([]); setRowSources([]); setRowIds([]); setInclusion(new Map()); setNotes([]); setJobIds([]);
    setFailedDocuments([]); setError(null);
  }

  const multipleDocuments = new Set(rowSources).size > 1;

  // Doublons potentiels : pour chaque ligne du preview, on cherche une tx
  // existante du même compte qui correspond (même date, même type, même
  // montant, même ticker, ± précision raisonnable). C'est un AVERTISSEMENT —
  // on ne bloque pas l'import car un utilisateur peut légitimement avoir
  // deux ordres identiques le même jour. Charge à lui de supprimer la ligne.
  const duplicatesByRow = useMemo(() => {
    const map = new Map<number, Transaction>();
    if (!accountId || rows.length === 0 || existingTxs.length === 0) return map;
    rows.forEach((r, i) => {
      if (!r.date || !Number.isFinite(r.amount)) return;
      const dup = findDuplicateTransaction(
        {
          type: r.type,
          date: r.date,
          amount: r.amount,
          currency: (r.currency ?? selectedAccount?.currency ?? 'EUR').toUpperCase(),
          stock_symbol: r.stock_symbol ?? null,
          quantity: r.quantity ?? null,
          price_per_unit: r.price_per_unit ?? null,
          target_amount: r.target_amount ?? null,
          target_currency: r.target_currency?.toUpperCase() ?? null,
        },
        existingTxs,
        { accountId }
      );
      if (dup) map.set(i, dup);
    });
    return map;
  }, [rows, existingTxs, accountId, selectedAccount?.currency]);

  // Lignes présentes deux fois dans le lot (relevés qui se chevauchent, même
  // capture envoyée deux fois…) : avertissement, comme les doublons existants.
  const batchDuplicatesByRow = useMemo(
    () => (accountId ? findInBatchDuplicates(rows, accountId, selectedAccount?.currency ?? 'EUR') : new Map<number, number>()),
    [rows, accountId, selectedAccount?.currency]
  );
  const duplicateCount = new Set([...duplicatesByRow.keys(), ...batchDuplicatesByRow.keys()]).size;

  // Validation locale rapide pour griser le bouton commit s'il y a des lignes invalides.
  // Inclut la vérification du ticker : BUY/SELL/DIVIDEND avec un
  // symbole non 'valid' (inconnu OU vérification en cours) bloque le commit.
  const invalidRows = useMemo(() => {
    const errors: number[] = [];
    rows.forEach((r, i) => {
      if (!r.date || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) errors.push(i);
      else if (!Number.isFinite(r.amount) || r.amount <= 0) errors.push(i);
      else if (r.currency && !/^[A-Z]{3,10}$/.test(r.currency)) errors.push(i);
      else if ((r.type === 'BUY' || r.type === 'SELL') && (!r.stock_symbol || !r.quantity || !r.price_per_unit)) errors.push(i);
      else if (r.type === 'DIVIDEND' && !r.stock_symbol) errors.push(i);
      else if (
        r.type === 'CONVERSION' &&
        (!r.target_amount || r.target_amount <= 0 || !r.target_currency || !/^[A-Z]{3,10}$/.test(r.target_currency))
      ) {
        errors.push(i);
      }
      else if (r.type === 'CONVERSION' && r.stock_symbol) {
        errors.push(i);
      }
      else if (
        r.type === 'CONVERSION' &&
        (r.currency ?? selectedAccount?.currency ?? 'EUR').toUpperCase() === r.target_currency?.toUpperCase()
      ) {
        errors.push(i);
      }
      else if (
        (r.type === 'BUY' || r.type === 'SELL' || r.type === 'DIVIDEND') &&
        r.stock_symbol &&
        selectedAccount &&
        !accountTypeAllowsAsset(selectedAccount.type, r.stock_symbol)
      ) {
        errors.push(i);
      }
      else if (
        (r.type === 'BUY' || r.type === 'SELL' || r.type === 'DIVIDEND') &&
        r.stock_symbol &&
        tickerStatus.get(r.stock_symbol.toUpperCase()) !== 'valid'
      ) {
        errors.push(i);
      }
    });
    return errors;
  }, [rows, tickerStatus, selectedAccount]);

  // Ligne retenue pour l'import : choix de l'utilisateur, sinon tout sauf les doublons.
  const isIncluded = useCallback(
    (i: number) => inclusion.get(rowIds[i]) ?? !(duplicatesByRow.has(i) || batchDuplicatesByRow.has(i)),
    [inclusion, rowIds, duplicatesByRow, batchDuplicatesByRow]
  );
  const includedIndexes = useMemo(() => rows.map((_, i) => i).filter(isIncluded), [rows, isIncluded]);
  const includedRows = useMemo(() => includedIndexes.map((i) => rows[i]), [includedIndexes, rows]);
  // Seules les lignes retenues bloquent l'import : une ligne écartée n'a pas à être corrigée.
  const blockingRows = useMemo(() => invalidRows.filter(isIncluded), [invalidRows, isIncluded]);
  const excludedCount = rows.length - includedIndexes.length;
  const reviewCount = includedRows.filter((r) => r.symbol_check === 'to_review').length;
  const needsAttention = (i: number) =>
    invalidRows.includes(i) || duplicatesByRow.has(i) || batchDuplicatesByRow.has(i) || rows[i]?.symbol_check === 'to_review' || rows[i]?.symbol_check === 'unresolved';

  const cashPreview = useMemo(
    () =>
      buildImportCashPreview(
        existingTxs,
        includedRows,
        accountId,
        selectedAccount?.currency ?? 'EUR'
      ),
    [existingTxs, includedRows, accountId, selectedAccount?.currency]
  );
  const cashPreviewIssue = existingTxsLoading ? null : cashPreview.firstIssue;

  const hasAssetMismatch = useMemo(() => {
    if (!selectedAccount) return false;
    return rows.some(
      (r) =>
        (r.type === 'BUY' || r.type === 'SELL' || r.type === 'DIVIDEND') &&
        r.stock_symbol &&
        !accountTypeAllowsAsset(selectedAccount.type, r.stock_symbol)
    );
  }, [rows, selectedAccount]);

  async function handleCommit() {
    if (submitting) return;
    setError(null);
    if (jobIds.length === 0) return;
    if (blockingRows.length > 0) {
      setError(`${blockingRows.length} ligne(s) à corriger. Corrigez-les ou écartez-les avant de continuer.`);
      return;
    }
    if (includedRows.length === 0) {
      setError('Aucune ligne retenue pour l’import.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/import/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          import_job_id: jobIds[0],
          import_job_ids: jobIds,
          account_id: accountId,
          transactions: includedRows,
        }),
      });
      if (res.status === 402) {
        const data = await res.json().catch(() => ({}));
        setError(data.message ?? 'L\'import de transactions est réservé à l’offre Pro.');
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(getApiErrorMessage(data, 'Erreur lors de l\'import.', res.status));
        return;
      }
      const data = await res.json();
      setCommittedSummary({ inserted: data.inserted ?? 0, total: data.total ?? includedRows.length });
      setStep('done');
      // L'import offert est consommé : menus et boutons d'import se ferment
      // (sans recharger la page, qui afficherait alors l'écran « déjà utilisé »).
      if (offered) consumeOfferedImport();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur réseau');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="py-5 sm:py-8">
      <PageContainer>
        {/* Parcours guidé : colonne centrée, assez large pour le tableau de vérification. */}
        <div className="mx-auto max-w-5xl">
          <PageHeader
            title="Importer des transactions"
            description="Jusqu’à 5 documents à la fois : CSV, Excel, PDF, photos ou captures d’écran de relevés, ou texte collé. Une IA extrait les transactions ; vous validez avant import."
          />

          {offered && step !== 'done' && (
            <div className="mb-4 flex items-start gap-2 rounded-xl border border-[color:var(--rule)] bg-[color:var(--paper-2)] px-4 py-3 text-sm text-[color:var(--ink)]">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-[color:var(--accent)]" aria-hidden="true" />
              <p>
                <span className="font-medium">Votre premier import est offert.</span>{' '}
                <span className="text-[color:var(--ink-soft)]">
                  Réunissez vos relevés dans ce lot (jusqu’à 5 documents) : il compte pour un seul import, dans la limite de {PLANS.free.maxTransactions} transactions au total de l’offre Free.
                </span>
              </p>
            </div>
          )}

          {step === 'upload' && (
            <div className="bg-white dark:bg-zinc-900 rounded-xl sm:rounded-2xl border border-zinc-200 dark:border-zinc-800 p-4 sm:p-6 lg:p-8 space-y-5 sm:space-y-6">
              <div>
                <label className="block text-sm sm:text-base font-medium text-zinc-700 dark:text-zinc-300 mb-1.5 sm:mb-2">
                  Compte de destination
                </label>
                <select
                  value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}
                  disabled={accountsLoading || accounts.length === 0}
                  className="w-full px-3 py-2 sm:py-2.5 text-sm sm:text-base border border-zinc-300 dark:border-zinc-700 rounded-lg bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 focus:ring-2 focus:ring-blue-500"
                >
                  {accounts.length === 0 && <option value="">Aucun compte disponible</option>}
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.type})
                    </option>
                  ))}
                </select>
                {selectedAccount && !accountAcceptsPositions && (
                  <p className="mt-1.5 text-xs text-amber-600 dark:text-amber-400 inline-flex items-start gap-1">
                    <Info className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                    Ce compte ne supporte pas les positions : seules les transactions cash (DEPOSIT, WITHDRAWAL, INTEREST, FEE) seront acceptées.
                  </p>
                )}
                {selectedAccount && hasAssetMismatch && (
                  <p className="mt-1.5 text-xs text-red-600 dark:text-red-400 inline-flex items-start gap-1">
                    <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                    {assetAccountMismatchMessage(selectedAccount.type)}
                  </p>
                )}
              </div>

              <div>
                <div className="flex gap-2 sm:gap-3 mb-3 sm:mb-4">
                  <button
                    type="button"
                    onClick={() => setMode('file')}
                    className={`flex-1 inline-flex items-center justify-center gap-2 px-3 py-2 sm:py-2.5 text-sm sm:text-base rounded-lg border transition-colors ${
                      mode === 'file'
                        ? 'bg-blue-50 dark:bg-blue-900/30 border-blue-500 text-blue-700 dark:text-blue-300'
                        : 'border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <FileText className="h-4 w-4 sm:h-5 sm:w-5" />
                    Fichier
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('text')}
                    className={`flex-1 inline-flex items-center justify-center gap-2 px-3 py-2 sm:py-2.5 text-sm sm:text-base rounded-lg border transition-colors ${
                      mode === 'text'
                        ? 'bg-blue-50 dark:bg-blue-900/30 border-blue-500 text-blue-700 dark:text-blue-300'
                        : 'border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <ClipboardPaste className="h-4 w-4 sm:h-5 sm:w-5" />
                    Texte collé
                  </button>
                </div>

                {mode === 'file' && (
                  <div className="space-y-3">
                    <label
                      onDragOver={(e) => { e.preventDefault(); setDragActive(true); }}
                      onDragLeave={() => setDragActive(false)}
                      onDrop={(e) => { e.preventDefault(); setDragActive(false); addFiles(e.dataTransfer.files); }}
                      className={`flex flex-col items-center justify-center gap-2 sm:gap-3 px-4 py-8 sm:py-12 lg:py-16 border-2 border-dashed rounded-lg sm:rounded-xl transition-colors ${
                        files.length >= MAX_IMPORT_FILES
                          ? 'border-zinc-200 dark:border-zinc-800 opacity-60 cursor-not-allowed'
                          : dragActive
                            ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20 cursor-pointer'
                            : 'border-zinc-300 dark:border-zinc-700 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                      }`}
                    >
                      <Upload className="h-6 w-6 sm:h-8 sm:w-8 lg:h-10 lg:w-10 text-zinc-400" />
                      <span className="text-sm sm:text-base text-zinc-600 dark:text-zinc-400 text-center px-2">
                        {files.length === 0
                          ? 'Cliquez ou déposez jusqu’à 5 documents'
                          : files.length >= MAX_IMPORT_FILES
                            ? `${MAX_IMPORT_FILES} documents sélectionnés (maximum)`
                            : 'Ajouter d’autres documents'}
                      </span>
                      <span className="text-xs sm:text-sm text-zinc-400 text-center">
                        CSV, XLSX, PDF, JPG, PNG, WebP — 10 MB max par document, {MAX_IMPORT_FILES} documents max
                      </span>
                      <input
                        type="file"
                        multiple
                        disabled={files.length >= MAX_IMPORT_FILES}
                        accept=".csv,.xlsx,.xls,.pdf,.jpg,.jpeg,.png,.webp,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/pdf,image/jpeg,image/png,image/webp"
                        onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }}
                        className="hidden"
                      />
                    </label>

                    {files.length > 0 && (
                      <ul className="divide-y divide-zinc-100 dark:divide-zinc-800 rounded-lg border border-zinc-200 dark:border-zinc-800">
                        {files.map((f, i) => (
                          <li key={`${f.name}-${f.size}-${f.lastModified}`} className="flex items-center gap-3 px-3 py-2 text-sm">
                            <FileText className="h-4 w-4 shrink-0 text-zinc-400" />
                            <span className="min-w-0 flex-1 truncate text-zinc-800 dark:text-zinc-200">{f.name}</span>
                            <span className="shrink-0 text-xs tabular-nums text-zinc-400">
                              {f.size >= 1024 * 1024 ? `${(f.size / 1024 / 1024).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(f.size / 1024))} KB`}
                            </span>
                            <button
                              type="button"
                              onClick={() => removeFile(i)}
                              disabled={submitting}
                              aria-label={`Retirer ${f.name}`}
                              className="shrink-0 rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                            >
                              <X className="h-4 w-4" />
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}

                    {fileNotice && (
                      <p className="text-xs sm:text-sm text-amber-700 dark:text-amber-400 inline-flex items-start gap-1.5">
                        <Info className="h-3.5 w-3.5 sm:h-4 sm:w-4 mt-0.5 shrink-0" />
                        <span>Non ajouté — {fileNotice}</span>
                      </p>
                    )}
                  </div>
                )}

                {mode === 'text' && (
                  <textarea
                    value={pastedText}
                    onChange={(e) => setPastedText(e.target.value)}
                    rows={10}
                    placeholder="Collez ici un extrait de transactions (relevé email, copier-coller depuis l'app de votre courtier, etc.)"
                    className="w-full px-3 py-2 sm:py-2.5 text-sm sm:text-base font-mono border border-zinc-300 dark:border-zinc-700 rounded-lg bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 focus:ring-2 focus:ring-blue-500 sm:min-h-[16rem]"
                  />
                )}
              </div>

              {error && (
                <div role="alert" className="rounded-lg bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 px-3 py-2 text-sm text-red-700 dark:text-red-300">
                  {error}
                </div>
              )}

              <button
                onClick={handleParse}
                disabled={submitting || accounts.length === 0}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 sm:py-3 text-sm sm:text-base font-medium btn-ink rounded-lg disabled:opacity-50 transition-colors"
              >
                {submitting ? <Loader2 className="h-4 w-4 sm:h-5 sm:w-5 animate-spin" /> : <Upload className="h-4 w-4 sm:h-5 sm:w-5" />}
                {submitting
                  ? progress && progress.total > 1
                    ? `Analyse du document ${progress.current} sur ${progress.total}…`
                    : 'Analyse en cours…'
                  : mode === 'file' && files.length > 1
                    ? `Analyser les ${files.length} documents`
                    : 'Analyser'}
              </button>
            </div>
          )}

          {step === 'preview' && (
            <div className="space-y-4 sm:space-y-5">
              <div className="bg-white dark:bg-zinc-900 rounded-xl sm:rounded-2xl border border-zinc-200 dark:border-zinc-800 p-4 sm:p-5 lg:p-6">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div>
                    <div className="text-sm sm:text-base font-medium text-zinc-900 dark:text-zinc-100">
                      {rows.length} transaction(s) extraite(s)
                    </div>
                    {jobIds.length > 1 && (
                      <div className="mt-0.5 text-xs sm:text-sm text-zinc-500 dark:text-zinc-400">
                        depuis {jobIds.length} documents
                      </div>
                    )}
                    {duplicateCount > 0 && (
                      <div className="mt-1.5 inline-flex items-center gap-1 text-xs sm:text-sm text-amber-700 dark:text-amber-400">
                        <Copy className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                        {duplicateCount} doublon(s) potentiel(s), écarté(s) par défaut
                      </div>
                    )}
                    {reviewCount > 0 && (
                      <div className="mt-1 text-xs sm:text-sm text-zinc-600 dark:text-zinc-400">
                        {reviewCount} ligne(s) dont le titre a été identifié d’après le libellé : vérifiez le nom affiché.
                      </div>
                    )}
                  </div>
                  <button
                    onClick={resetImport}
                    className="text-xs sm:text-sm text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300"
                  >
                    Recommencer
                  </button>
                </div>
              </div>

              {failedDocuments.length > 0 && (
                <div role="alert" className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-3 sm:p-4 text-sm text-red-800 dark:text-red-200">
                  <div className="font-medium mb-1 sm:mb-1.5 inline-flex items-center gap-1.5 sm:text-base">
                    <AlertTriangle className="h-4 w-4 sm:h-5 sm:w-5" />
                    {failedDocuments.length} document(s) non analysé(s), absents de la vérification
                  </div>
                  <ul className="list-disc list-inside space-y-0.5 text-xs sm:text-sm">
                    {failedDocuments.map((f) => (
                      <li key={f.name}><span className="font-medium">{f.name}</span> : {f.message}</li>
                    ))}
                  </ul>
                </div>
              )}

              {notes.length > 0 && (
                <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl p-3 sm:p-4 text-sm text-amber-800 dark:text-amber-200">
                  <div className="font-medium mb-1 sm:mb-1.5 inline-flex items-center gap-1.5 sm:text-base">
                    <AlertTriangle className="h-4 w-4 sm:h-5 sm:w-5" /> Remarques de l&apos;analyse
                  </div>
                  <ul className="list-disc list-inside space-y-0.5 sm:space-y-1 text-xs sm:text-sm">
                    {notes.map((n, i) => (
                      <li key={i}>
                        {n.row !== undefined && <span className="font-mono mr-1">[L{n.row}]</span>}
                        {n.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {rows.length > 0 && (
                <div
                  className={`rounded-xl border p-3 sm:p-4 text-sm ${
                    cashPreviewIssue
                      ? 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200'
                      : 'bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                  }`}
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div className="font-medium inline-flex items-center gap-1.5 sm:text-base">
                      {cashPreviewIssue ? (
                        <AlertTriangle className="h-4 w-4 sm:h-5 sm:w-5 shrink-0" />
                      ) : (
                        <Info className="h-4 w-4 sm:h-5 sm:w-5 shrink-0" />
                      )}
                      Tr&eacute;sorerie projet&eacute;e apr&egrave;s import
                    </div>
                    {existingTxsLoading && (
                      <span className="inline-flex items-center gap-1 text-xs opacity-80">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Chargement des transactions existantes
                      </span>
                    )}
                  </div>

                  {cashPreviewIssue && (
                    <p className="mt-2 text-xs sm:text-sm">
                      Premier blocage : solde {cashPreviewIssue.currency} &agrave;{' '}
                      {formatSignedCurrency(cashPreviewIssue.balance, cashPreviewIssue.currency)} le{' '}
                      {cashPreviewIssue.date}
                      {cashPreviewIssue.rowIndex !== null
                        ? ` sur la ligne ${cashPreviewIssue.rowIndex + 1}`
                        : ' sur une transaction existante'}
                      . Le solde final peut &ecirc;tre positif si le cr&eacute;dit arrive apr&egrave;s ce d&eacute;bit.
                    </p>
                  )}

                  {existingTxsLoading ? (
                    <p className="mt-2 text-xs sm:text-sm opacity-80">
                      Les soldes seront affich&eacute;s d&egrave;s que les transactions existantes du compte seront charg&eacute;es.
                    </p>
                  ) : cashPreview.buckets.length > 0 ? (
                    <div className="mt-3 overflow-x-auto">
                      <table className="w-full min-w-[34rem] text-xs sm:text-sm">
                        <thead className={cashPreviewIssue ? 'text-red-700/80 dark:text-red-200/80' : 'text-emerald-700/80 dark:text-emerald-200/80'}>
                          <tr className="text-left">
                            <th className="py-1.5 pr-3 font-medium">Devise</th>
                            <th className="py-1.5 px-3 font-medium text-right">Avant import</th>
                            <th className="py-1.5 px-3 font-medium text-right">Impact import</th>
                            <th className="py-1.5 pl-3 font-medium text-right">Apr&egrave;s import</th>
                          </tr>
                        </thead>
                        <tbody>
                          {cashPreview.buckets.map((bucket) => (
                            <tr key={bucket.currency} className="border-t border-current/15">
                              <td className="py-1.5 pr-3 font-medium">{bucket.currency}</td>
                              <td className="py-1.5 px-3 text-right tabular-nums">
                                {formatCurrency(bucket.before, bucket.currency)}
                              </td>
                              <td className="py-1.5 px-3 text-right tabular-nums">
                                {formatSignedCurrency(bucket.importDelta, bucket.currency)}
                              </td>
                              <td className={`py-1.5 pl-3 text-right tabular-nums font-medium ${bucket.after < -0.005 ? 'text-red-700 dark:text-red-200' : ''}`}>
                                {formatCurrency(bucket.after, bucket.currency)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="mt-2 text-xs sm:text-sm opacity-80">
                      Aucun mouvement cash d&eacute;tect&eacute; dans les lignes extraites.
                    </p>
                  )}
                </div>
              )}

              {rows.some((_, i) => needsAttention(i)) && (
                <label className="inline-flex items-center gap-2 text-xs sm:text-sm text-zinc-700 dark:text-zinc-300">
                  <input type="checkbox" checked={onlyIssues} onChange={(e) => setOnlyIssues(e.target.checked)} className="h-4 w-4 rounded border-zinc-300" />
                  <Filter className="h-3.5 w-3.5" aria-hidden="true" />
                  Afficher seulement les lignes à vérifier ({rows.filter((_, i) => needsAttention(i)).length})
                </label>
              )}

              <div className="bg-white dark:bg-zinc-900 rounded-xl sm:rounded-2xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs sm:text-sm">
                    <thead className="bg-zinc-50 dark:bg-zinc-800/50 text-zinc-500 dark:text-zinc-400 text-left">
                      <tr>
                        <th className="px-3 py-2.5 sm:py-3 font-medium">
                          <input
                            type="checkbox"
                            aria-label="Importer toutes les lignes"
                            checked={rows.length > 0 && includedIndexes.length === rows.length}
                            ref={(el) => { if (el) el.indeterminate = includedIndexes.length > 0 && includedIndexes.length < rows.length; }}
                            onChange={(e) => setIncluded(rows.map((_, i) => i), e.target.checked)}
                            className="h-4 w-4 rounded border-zinc-300"
                          />
                        </th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium">Date</th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium">Type</th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium">Symbole</th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium text-right">Qté</th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium text-right">Prix</th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium text-right">Montant</th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium">Devise</th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium text-right">Cible</th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium">Devise cible</th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium text-right">Frais</th>
                        <th className="px-3 py-2.5 sm:py-3 font-medium">Description</th>
                        <th className="px-3 py-2.5 sm:py-3 w-8" />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r, idx) => {
                        if (onlyIssues && !needsAttention(idx)) return null;
                        const included = isIncluded(idx);
                        const invalid = included && invalidRows.includes(idx);
                        const isStock = r.type === 'BUY' || r.type === 'SELL';
                        const isDividend = r.type === 'DIVIDEND';
                        const isConversion = r.type === 'CONVERSION';
                        const rowCurrency = (r.currency ?? selectedAccount?.currency ?? 'EUR').toUpperCase();
                        const duplicate = duplicatesByRow.get(idx);
                        const batchDuplicateOf = batchDuplicatesByRow.get(idx);
                        const rowBg = invalid
                          ? 'bg-red-50/50 dark:bg-red-900/10'
                          : duplicate || batchDuplicateOf !== undefined
                            ? 'bg-amber-50/50 dark:bg-amber-900/10'
                            : '';
                        return (
                          <tr key={rowIds[idx] ?? idx} className={`border-t border-zinc-100 dark:border-zinc-800 ${rowBg} ${included ? '' : 'opacity-50'}`}>
                            <td className="px-3 py-2 sm:py-2.5 align-top">
                              <input
                                type="checkbox"
                                aria-label={included ? `Écarter la ligne ${idx + 1}` : `Importer la ligne ${idx + 1}`}
                                checked={included}
                                onChange={(e) => setIncluded([idx], e.target.checked)}
                                className="mt-1.5 h-4 w-4 rounded border-zinc-300"
                              />
                            </td>
                            <td className="px-2 py-2 sm:py-2.5 align-top">
                              <input
                                type="date"
                                value={r.date}
                                onChange={(e) => updateRow(idx, { date: e.target.value })}
                                className="w-32 sm:w-36 px-1.5 py-1 sm:py-1.5 text-xs sm:text-sm border border-zinc-200 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800"
                              />
                              {duplicate && (
                                <p
                                  className="mt-1 max-w-[8rem] sm:max-w-[9rem] text-[10px] sm:text-[11px] text-amber-700 dark:text-amber-400 inline-flex items-start gap-1"
                                  title={`Existante : ${duplicate.type} ${formatCurrency(duplicate.amount, duplicate.currency)} le ${formatDate(duplicate.date)}${duplicate.stock_symbol ? ` · ${duplicate.stock_symbol}` : ''}`}
                                >
                                  <Copy className="h-2.5 w-2.5 sm:h-3 sm:w-3 mt-0.5 shrink-0" />
                                  Doublon possible
                                </p>
                              )}
                              {!duplicate && batchDuplicateOf !== undefined && (
                                <p
                                  className="mt-1 max-w-[8rem] sm:max-w-[9rem] text-[10px] sm:text-[11px] text-amber-700 dark:text-amber-400 inline-flex items-start gap-1"
                                  title={`Identique à la ligne ${batchDuplicateOf + 1}${rowSources[batchDuplicateOf] ? ` (${rowSources[batchDuplicateOf]})` : ''}`}
                                >
                                  <Copy className="h-2.5 w-2.5 sm:h-3 sm:w-3 mt-0.5 shrink-0" />
                                  Déjà ligne {batchDuplicateOf + 1}
                                </p>
                              )}
                              {multipleDocuments && rowSources[idx] && (
                                <p
                                  className="mt-1 max-w-[8rem] sm:max-w-[9rem] truncate text-[10px] sm:text-[11px] text-zinc-500 dark:text-zinc-400"
                                  title={rowSources[idx]}
                                >
                                  {rowSources[idx]}
                                </p>
                              )}
                            </td>
                            <td className="px-2 py-2 sm:py-2.5">
                              <select
                                value={r.type}
                                onChange={(e) => {
                                  const nextType = e.target.value as TransactionType;
                                  updateRow(idx, {
                                    type: nextType,
                                    ...(nextType === 'CONVERSION'
                                      ? { stock_symbol: null, quantity: null, price_per_unit: null, fees: 0 }
                                      : { target_amount: null, target_currency: null }),
                                  });
                                }}
                                className="px-1.5 py-1 sm:py-1.5 text-xs sm:text-sm border border-zinc-200 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800"
                              >
                                {TX_TYPES.map((t) => (
                                  <option key={t.value} value={t.value}>{t.label}</option>
                                ))}
                              </select>
                            </td>
                            <td className="px-2 py-2 sm:py-2.5">
                              <ImportSymbolCell
                                value={r.stock_symbol ?? ''}
                                disabled={!isStock && !isDividend}
                                description={r.description}
                                isCryptoAccount={selectedAccount?.type === 'CRYPTO'}
                                status={
                                  !r.stock_symbol
                                    ? 'unknown'
                                    : selectedAccount && !accountTypeAllowsAsset(selectedAccount.type, r.stock_symbol)
                                      ? 'mismatch'
                                      : (tickerStatus.get(r.stock_symbol.toUpperCase()) ?? 'pending')
                                }
                                onChange={(symbol) => updateRow(idx, { stock_symbol: symbol, symbol_check: null, security_name: null })}
                              />
                              {(isStock || isDividend) && r.security_name && r.stock_symbol && (
                                <p className="mt-1 max-w-[11rem] truncate text-[10px] sm:text-[11px] text-zinc-500 dark:text-zinc-400" title={r.security_name}>
                                  {r.security_name}
                                </p>
                              )}
                              {(isStock || isDividend) && r.symbol_check === 'to_review' && r.stock_symbol && (
                                <p className="mt-0.5 inline-flex items-center gap-1 text-[10px] sm:text-[11px] text-amber-700 dark:text-amber-400" title="Identifié d’après le libellé du document">
                                  À vérifier
                                  <button type="button" onClick={() => updateRow(idx, { symbol_check: 'verified' })} className="underline underline-offset-2">
                                    C’est bon
                                  </button>
                                </p>
                              )}
                            </td>
                            <td className="px-2 py-2 sm:py-2.5 text-right">
                              <input
                                type="number"
                                step="0.0001"
                                value={r.quantity ?? ''}
                                onChange={(e) => updateRow(idx, { quantity: e.target.value ? Number(e.target.value) : null })}
                                disabled={!isStock}
                                className="w-20 sm:w-24 px-1.5 py-1 sm:py-1.5 text-xs sm:text-sm text-right border border-zinc-200 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800 disabled:opacity-40"
                              />
                            </td>
                            <td className="px-2 py-2 sm:py-2.5 text-right">
                              <input
                                type="number"
                                step="0.01"
                                value={r.price_per_unit ?? ''}
                                onChange={(e) => updateRow(idx, { price_per_unit: e.target.value ? Number(e.target.value) : null })}
                                disabled={!isStock}
                                className="w-20 sm:w-24 px-1.5 py-1 sm:py-1.5 text-xs sm:text-sm text-right border border-zinc-200 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800 disabled:opacity-40"
                              />
                            </td>
                            <td className="px-2 py-2 sm:py-2.5 text-right">
                              <input
                                type="number"
                                step="0.01"
                                value={r.amount}
                                onChange={(e) => updateRow(idx, { amount: Number(e.target.value) })}
                                className="w-24 sm:w-28 px-1.5 py-1 sm:py-1.5 text-xs sm:text-sm text-right border border-zinc-200 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800"
                              />
                            </td>
                            <td className="px-2 py-2 sm:py-2.5">
                              <input
                                type="text"
                                value={rowCurrency}
                                onChange={(e) => updateRow(idx, { currency: e.target.value.toUpperCase() })}
                                maxLength={10}
                                className="w-16 sm:w-20 px-1.5 py-1 sm:py-1.5 text-xs sm:text-sm border border-zinc-200 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800 uppercase"
                              />
                            </td>
                            <td className="px-2 py-2 sm:py-2.5 text-right">
                              <input
                                type="number"
                                step="0.01"
                                value={r.target_amount ?? ''}
                                onChange={(e) => updateRow(idx, { target_amount: e.target.value ? Number(e.target.value) : null })}
                                disabled={!isConversion}
                                className="w-24 sm:w-28 px-1.5 py-1 sm:py-1.5 text-xs sm:text-sm text-right border border-zinc-200 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800 disabled:opacity-40"
                              />
                            </td>
                            <td className="px-2 py-2 sm:py-2.5">
                              <input
                                type="text"
                                value={r.target_currency ?? ''}
                                onChange={(e) => updateRow(idx, { target_currency: e.target.value.toUpperCase() })}
                                disabled={!isConversion}
                                maxLength={10}
                                className="w-16 sm:w-20 px-1.5 py-1 sm:py-1.5 text-xs sm:text-sm border border-zinc-200 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800 uppercase disabled:opacity-40"
                              />
                            </td>
                            <td className="px-2 py-2 sm:py-2.5 text-right">
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={r.fees ?? 0}
                                onChange={(e) => updateRow(idx, { fees: Number(e.target.value) })}
                                disabled={r.type === 'FEE' || isConversion}
                                className="w-20 sm:w-24 px-1.5 py-1 sm:py-1.5 text-xs sm:text-sm text-right border border-zinc-200 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800 disabled:opacity-40"
                              />
                            </td>
                            <td className="px-2 py-2 sm:py-2.5">
                              <input
                                type="text"
                                value={r.description ?? ''}
                                onChange={(e) => updateRow(idx, { description: e.target.value })}
                                className="w-40 sm:w-48 lg:w-56 px-1.5 py-1 sm:py-1.5 text-xs sm:text-sm border border-zinc-200 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800"
                              />
                            </td>
                            <td className="px-2 py-2 sm:py-2.5 text-center">
                              <button
                                onClick={() => removeRow(idx)}
                                aria-label="Supprimer la ligne"
                                className="text-red-500 hover:text-red-700"
                              >
                                <Trash2 className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                      {rows.length === 0 && (
                        <tr>
                          <td colSpan={13} className="px-3 py-6 text-center text-zinc-500 dark:text-zinc-400 text-sm">
                            Aucune transaction extraite. Reprenez un autre fichier ou ajustez le contenu.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {error && (
                <div role="alert" className="rounded-lg bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 px-3 py-2 text-sm text-red-700 dark:text-red-300">
                  {error}
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-3 sm:gap-2 sm:items-center sm:justify-between">
                <div className="text-xs sm:text-sm text-zinc-500 dark:text-zinc-400">
                  <p>
                    {blockingRows.length > 0
                      ? `${blockingRows.length} ligne(s) à corriger, ou à écarter, avant import.`
                      : `${includedRows.length} transaction(s) prêtes à importer.`}
                    {excludedCount > 0 && ` ${excludedCount} écartée(s).`}
                    {offered && blockingRows.length === 0 && ' Cette validation utilise votre import offert.'}
                  </p>
                  {blockingRows.length > 0 && (
                    <button type="button" onClick={() => setIncluded(blockingRows, false)} className="mt-1 font-medium text-zinc-700 underline underline-offset-4 hover:text-zinc-900 dark:text-zinc-300 dark:hover:text-zinc-100">
                      Écarter les {blockingRows.length} ligne(s) à corriger et importer le reste
                    </button>
                  )}
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => { setStep('upload'); setError(null); }}
                    className="px-4 sm:px-5 py-2 sm:py-2.5 text-sm sm:text-base border border-zinc-300 dark:border-zinc-700 rounded-lg text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    Annuler
                  </button>
                  <button
                    onClick={handleCommit}
                    disabled={submitting || includedRows.length === 0 || blockingRows.length > 0}
                    className="inline-flex items-center gap-2 px-4 sm:px-5 py-2 sm:py-2.5 text-sm sm:text-base font-medium btn-ink rounded-lg disabled:opacity-50"
                  >
                    {submitting ? <Loader2 className="h-4 w-4 sm:h-5 sm:w-5 animate-spin" /> : <CheckCircle2 className="h-4 w-4 sm:h-5 sm:w-5" />}
                    Importer {includedRows.length} transaction(s)
                  </button>
                </div>
              </div>
            </div>
          )}

          {step === 'done' && committedSummary && (
            <div className="mt-8 sm:mt-10 bg-white dark:bg-zinc-900 rounded-xl sm:rounded-2xl border border-zinc-200 dark:border-zinc-800 p-6 sm:p-8 lg:p-10 text-center">
              <CheckCircle2 className="h-12 w-12 sm:h-14 sm:w-14 mx-auto text-emerald-500 mb-3 sm:mb-4" />
              <h2 className="text-xl sm:text-2xl lg:text-3xl font-semibold text-zinc-900 dark:text-zinc-100">
                Import terminé
              </h2>
              <p className="mt-1.5 sm:mt-2 text-sm sm:text-base text-zinc-500 dark:text-zinc-400">
                {committedSummary.inserted} transaction(s) ajoutée(s) sur {committedSummary.total}.
              </p>
              <div className="mt-6 sm:mt-8 flex flex-col sm:flex-row gap-2 sm:gap-3 justify-center">
                <Link
                  href="/dashboard"
                  className="px-4 sm:px-5 py-2 sm:py-2.5 text-sm sm:text-base btn-ink rounded-lg"
                >
                  Voir le tableau de bord
                </Link>
                {!offered && (
                  <button
                    onClick={() => {
                      resetImport();
                      setFiles([]); setFileNotice(null); setPastedText('');
                      setCommittedSummary(null);
                    }}
                    className="px-4 sm:px-5 py-2 sm:py-2.5 text-sm sm:text-base border border-zinc-300 dark:border-zinc-700 rounded-lg text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800"
                  >
                    Importer d’autres documents
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </PageContainer>
    </main>
  );
}
