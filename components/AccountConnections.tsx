'use client';

// Synchronisation automatique d'un compte crypto : adresses (Bitcoin, xpub de
// Ledger, EVM, Solana) et plateformes (clé API en lecture seule).

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Link2, Loader2, Plus, RefreshCw, Trash2, KeyRound, Wallet, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { detectAddress, shortIdentifier } from '@/lib/sync/address';
import { getApiErrorMessage } from '@/lib/api-errors';
import { formatDate } from '@/lib/utils';
import { useToast } from './Toast';

export interface AccountConnection {
  id: string;
  account_id: string;
  kind: string;
  identifier: string | null;
  label: string | null;
  status: 'pending' | 'syncing' | 'ok' | 'error' | 'limit_reached';
  last_synced_at: string | null;
  last_error: string | null;
  created_at: string;
}

interface SyncResult {
  status: string;
  inserted: number;
  complete: boolean;
  notes: string[];
  error?: string;
}

const KIND_LABEL: Record<string, string> = {
  btc_address: 'Bitcoin',
  btc_xpub: 'Bitcoin · compte complet (xpub)',
  evm_address: 'Ethereum et réseaux EVM',
  sol_address: 'Solana',
  binance: 'Binance',
  coinbase: 'Coinbase',
  kraken: 'Kraken',
  bitpanda: 'Bitpanda',
};

type Exchange = 'binance' | 'coinbase' | 'kraken' | 'bitpanda';

const EXCHANGES: Array<{ id: Exchange; name: string; keyLabel: string; secretLabel: string | null; help: string }> = [
  { id: 'binance', name: 'Binance', keyLabel: 'Clé API', secretLabel: 'Clé secrète', help: 'Profil → Gestion des API → Créer une API (générée par le système). Ne cochez que « Activer la lecture ».' },
  { id: 'coinbase', name: 'Coinbase', keyLabel: 'Nom de la clé API (organizations/…/apiKeys/…)', secretLabel: 'Clé privée', help: 'Sur la plateforme développeurs Coinbase (CDP) : créez une clé API avec la seule permission « View ».' },
  { id: 'kraken', name: 'Kraken', keyLabel: 'Clé API', secretLabel: 'Clé privée', help: 'Paramètres → API → Créer une clé. Cochez uniquement « Query Funds » et « Query Ledger Entries ».' },
  { id: 'bitpanda', name: 'Bitpanda', keyLabel: 'Clé API', secretLabel: null, help: 'Profil → Paramètres → Clé API. Cochez uniquement « Lecture » (Read).' },
];

// Une seule lecture pour toutes les cartes de la page.
let listPromise: Promise<AccountConnection[]> | null = null;
function loadConnections(force = false): Promise<AccountConnection[]> {
  if (!listPromise || force) {
    listPromise = fetch('/api/connections', { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : { connections: [] }))
      .then((data: { connections?: AccountConnection[] }) => data.connections ?? [])
      .catch(() => []);
  }
  return listPromise;
}

function summarize(result: SyncResult): string {
  if (result.status === 'error') return result.error ?? 'La synchronisation a échoué.';
  if (result.status === 'limit_reached') return result.error ?? 'Limite de votre offre atteinte.';
  const head = result.inserted > 0 ? `${result.inserted} opération${result.inserted > 1 ? 's' : ''} importée${result.inserted > 1 ? 's' : ''}.` : 'Déjà à jour.';
  return [head, ...result.notes].join(' ');
}

export function AccountConnections({ accountId, onSynced }: { accountId: string; onSynced?: () => void | Promise<void> }) {
  const toast = useToast();
  const [connections, setConnections] = useState<AccountConnection[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<AccountConnection | null>(null);

  const refresh = useCallback(async (force = false) => {
    const all = await loadConnections(force);
    setConnections(all.filter(c => c.account_id === accountId));
  }, [accountId]);

  useEffect(() => {
    let alive = true;
    loadConnections().then(all => {
      if (alive) setConnections(all.filter(c => c.account_id === accountId));
    });
    return () => {
      alive = false;
    };
  }, [accountId]);

  /** Relance tant que l'historique n'est pas entièrement récupéré (plateformes à long historique). */
  const followUp = useCallback(async (id: string, first: SyncResult) => {
    let result = first;
    for (let round = 0; round < 6 && result.status === 'ok' && !result.complete; round++) {
      const res = await fetch(`/api/connections/${id}/sync`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.sync) break;
      result = { ...data.sync, inserted: result.inserted + (data.sync.inserted ?? 0) };
    }
    return result;
  }, []);

  const syncNow = async (connection: AccountConnection) => {
    setBusyId(connection.id);
    try {
      const res = await fetch(`/api/connections/${connection.id}/sync`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.show({ kind: 'error', message: getApiErrorMessage(data, 'Synchronisation impossible.', res.status) });
        return;
      }
      if (data.sync?.status === 'busy') {
        toast.show({ kind: 'info', message: 'Une synchronisation est déjà en cours.' });
        return;
      }
      const result = await followUp(connection.id, data.sync);
      toast.show({ kind: result.status === 'ok' ? 'success' : 'error', message: summarize(result) });
      await refresh(true);
      if (result.inserted > 0) await onSynced?.();
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (connection: AccountConnection, purge: boolean) => {
    setBusyId(connection.id);
    try {
      const res = await fetch(`/api/connections/${connection.id}${purge ? '?purge=1' : ''}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.show({ kind: 'error', message: getApiErrorMessage(data, 'Impossible de retirer cette connexion.', res.status) });
        return;
      }
      toast.show({ kind: 'success', message: purge ? 'Connexion et opérations importées retirées.' : 'Connexion retirée ; les opérations importées restent sur le compte.' });
      setRemoving(null);
      await refresh(true);
      if (purge) await onSynced?.();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="mt-4 rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 sm:p-4" aria-label="Synchronisation automatique">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
            <Link2 className="h-4 w-4 text-orange-500" />
            Synchronisation automatique
          </h3>
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
            Collez une adresse ou branchez une plateforme : Fi-Hub récupère l&apos;historique puis les nouvelles opérations chaque jour.
          </p>
        </div>
        {!adding && (
          <button type="button" onClick={() => setAdding(true)} className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700">
            <Plus className="h-3.5 w-3.5" />
            Ajouter
          </button>
        )}
      </div>

      {connections === null ? (
        <p className="mt-3 text-xs text-zinc-500">Chargement…</p>
      ) : connections.length > 0 && (
        <ul className="mt-3 divide-y divide-zinc-100 dark:divide-zinc-800">
          {connections.map(c => (
            <li key={c.id} className="py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100 truncate">
                  {c.label || KIND_LABEL[c.kind] || c.kind}
                  {c.identifier && <span className="ml-2 font-mono text-xs font-normal text-zinc-500" title={c.identifier}>{shortIdentifier(c.identifier)}</span>}
                </p>
                <p className={`text-xs ${c.status === 'error' || c.status === 'limit_reached' ? 'text-red-600 dark:text-red-400' : 'text-zinc-500 dark:text-zinc-400'}`}>
                  {c.status === 'syncing' || busyId === c.id ? 'Synchronisation en cours…'
                    : c.status === 'error' || c.status === 'limit_reached' ? (c.last_error ?? 'Erreur de synchronisation')
                    : c.last_synced_at ? <>Synchronisé le {formatDate(c.last_synced_at)}</>
                    : 'En attente de synchronisation'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => syncNow(c)} disabled={busyId !== null} className="inline-flex items-center gap-1 rounded-md border border-zinc-200 dark:border-zinc-700 px-2 py-1 text-xs text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50">
                  {busyId === c.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                  Synchroniser
                </button>
                <button type="button" onClick={() => setRemoving(c)} disabled={busyId !== null} aria-label="Retirer la connexion" className="rounded-md p-1.5 text-zinc-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-50">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
              {removing?.id === c.id && (
                <div className="basis-full rounded-md bg-zinc-50 dark:bg-zinc-800/60 p-3 text-xs text-zinc-700 dark:text-zinc-200">
                  <p className="font-medium">Retirer cette connexion ?</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button type="button" onClick={() => remove(c, false)} className="rounded-md border border-zinc-300 dark:border-zinc-600 px-2.5 py-1 hover:bg-white dark:hover:bg-zinc-900">Garder les opérations importées</button>
                    <button type="button" onClick={() => remove(c, true)} className="rounded-md bg-red-600 px-2.5 py-1 text-white hover:bg-red-700">Retirer aussi les opérations</button>
                    <button type="button" onClick={() => setRemoving(null)} className="px-2.5 py-1 text-zinc-500">Annuler</button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {adding && (
        <AddConnectionForm
          accountId={accountId}
          onCancel={() => setAdding(false)}
          onCreated={async (result) => {
            setAdding(false);
            await refresh(true);
            if (result) toast.show({ kind: result.status === 'ok' ? 'success' : 'error', message: summarize(result) });
            if (result?.inserted) await onSynced?.();
          }}
          followUp={followUp}
        />
      )}
    </section>
  );
}

function AddConnectionForm({
  accountId,
  onCancel,
  onCreated,
  followUp,
}: {
  accountId: string;
  onCancel: () => void;
  onCreated: (result: SyncResult | null) => void | Promise<void>;
  followUp: (id: string, first: SyncResult) => Promise<SyncResult>;
}) {
  const [tab, setTab] = useState<'address' | 'exchange'>('address');
  const [address, setAddress] = useState('');
  const [exchange, setExchange] = useState<Exchange>('binance');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; upgrade?: boolean } | null>(null);

  const detected = useMemo(() => (address.trim() ? detectAddress(address) : null), [address]);
  const exchangeInfo = EXCHANGES.find(e => e.id === exchange)!;
  const canSubmit = tab === 'address' ? !!detected : apiKey.trim().length > 3 && (!exchangeInfo.secretLabel || apiSecret.trim().length > 3);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit || busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = tab === 'address'
        ? { account_id: accountId, address: address.trim(), label: label.trim() || undefined }
        : { account_id: accountId, exchange, api_key: apiKey.trim(), api_secret: apiSecret.trim() || undefined, label: label.trim() || undefined };
      const res = await fetch('/api/connections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError({ message: getApiErrorMessage(data, 'Impossible d\'ajouter cette connexion.', res.status), upgrade: res.status === 402 });
        return;
      }
      const result = data.sync ? await followUp(data.connection.id, data.sync) : null;
      setApiSecret('');
      await onCreated(result);
    } finally {
      setBusy(false);
    }
  };

  const tabClass = (active: boolean) => `flex-1 inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium ${active ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-sm' : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'}`;
  const inputClass = 'mt-1 w-full rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-blue-500';

  return (
    <form onSubmit={submit} className="mt-3 space-y-3 rounded-lg bg-zinc-50 dark:bg-zinc-800/40 p-3">
      <div className="flex gap-1 rounded-lg bg-zinc-100 dark:bg-zinc-800 p-1" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'address'} className={tabClass(tab === 'address')} onClick={() => setTab('address')}>
          <Wallet className="h-3.5 w-3.5" /> Adresse / Ledger
        </button>
        <button type="button" role="tab" aria-selected={tab === 'exchange'} className={tabClass(tab === 'exchange')} onClick={() => setTab('exchange')}>
          <KeyRound className="h-3.5 w-3.5" /> Plateforme
        </button>
      </div>

      {tab === 'address' ? (
        <div>
          <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
            Adresse publique ou clé publique étendue
            <input value={address} onChange={e => setAddress(e.target.value)} placeholder="bc1q…, xpub…, 0x…, adresse Solana" autoComplete="off" spellCheck={false} className={`${inputClass} font-mono`} />
          </label>
          <p className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">
            {detected
              ? <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="h-3.5 w-3.5" /> {detected.network}{detected.kind === 'btc_xpub' ? ' : toutes les adresses du compte seront suivies' : detected.kind === 'evm_address' ? ' (Ethereum, Arbitrum, Base, Optimism, Polygon, BNB Chain)' : ''}</span>
              : address.trim() ? 'Format non reconnu.'
              : <>Ledger : dans Ledger Live, ouvrez le compte → ⋯ → Modifier le compte → Avancé, et copiez la clé « xpub » pour suivre toutes ses adresses Bitcoin. Pour Ethereum ou Solana, l&apos;adresse du compte suffit.</>}
          </p>
          <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">Lecture seule : une adresse ne permet jamais de déplacer vos fonds. Ne collez jamais votre phrase de récupération.</p>
        </div>
      ) : (
        <div className="space-y-2">
          <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
            Plateforme
            <select value={exchange} onChange={e => setExchange(e.target.value as Exchange)} className={inputClass}>
              {EXCHANGES.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          </label>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">{exchangeInfo.help} Une clé en lecture seule ne permet ni retrait ni ordre ; elle est chiffrée chez nous.</p>
          <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
            {exchangeInfo.keyLabel}
            <input value={apiKey} onChange={e => setApiKey(e.target.value)} autoComplete="off" spellCheck={false} className={`${inputClass} font-mono`} />
          </label>
          {exchangeInfo.secretLabel && (
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              {exchangeInfo.secretLabel}
              {exchange === 'coinbase'
                ? <textarea value={apiSecret} onChange={e => setApiSecret(e.target.value)} rows={3} autoComplete="off" spellCheck={false} className={`${inputClass} font-mono text-xs`} />
                : <input type="password" value={apiSecret} onChange={e => setApiSecret(e.target.value)} autoComplete="off" className={`${inputClass} font-mono`} />}
            </label>
          )}
        </div>
      )}

      <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
        Nom (facultatif)
        <input value={label} onChange={e => setLabel(e.target.value)} maxLength={80} placeholder={tab === 'address' ? 'Ledger · Bitcoin' : exchangeInfo.name} className={inputClass} />
      </label>

      {error && (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-red-600 dark:text-red-400">
          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
          <span>
            {error.message}
            {error.upgrade && <> <Link href="/settings/billing" className="underline font-medium">Passer Pro</Link></>}
          </span>
        </p>
      )}
      {busy && <p className="text-xs text-zinc-500">Récupération de l&apos;historique… cela peut prendre une à deux minutes.</p>}

      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={busy} className="rounded-lg px-3 py-1.5 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800">Annuler</button>
        <button type="submit" disabled={!canSubmit || busy} className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50">
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Connecter et synchroniser
        </button>
      </div>
    </form>
  );
}
