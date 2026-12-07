'use client';

import { isPositionType } from '@/lib/transaction-kinds';
import React, { useState, useMemo } from 'react';
import { StockPosition, StockQuote, Transaction } from '@/lib/types';
import { EnrichedAccount } from '@/lib/hooks';
import { accountSupportsPositions, formatCurrency, formatCurrencyBreakdown, formatNumber, formatPercent, getAccountTypeLabel } from '@/lib/utils';
import { useInstrumentNames } from '@/lib/instrument-names-client';
import { convertToBase, type FxRateMap } from '@/lib/fx';
import { compareTransactionSequence } from '@/lib/transaction-ordering';
import { Wallet, History, ChevronDown, ChevronUp, BarChart2 } from 'lucide-react';

// Type pour les positions clôturées (vendues)
interface ClosedPosition {
  key: string;
  symbol: string;
  name: string;
  accountId: string;
  accountName: string;
  accountType: string;
  currency: string;
  totalBought: number;
  totalSold: number;
  avgBuyPrice: number;
  avgSellPrice: number;
  realizedGain: number;
  realizedGainInBase: number;
  realizedGainPercent: number;
  lastSellDate: string;
  /** Vente partielle : il reste des titres en portefeuille sur ce compte. */
  stillHeld: boolean;
}

// « +529,57 € » : le signe rend la plus-value lisible sans légende.
function formatSignedCurrency(amount: number, currency = 'EUR'): string {
  return `${amount > 0 ? '+' : ''}${formatCurrency(amount, currency)}`;
}

// Quantités entières sans décimales, fractions (crypto, ETF fractionnés) jusqu'à 6.
function formatQuantity(quantity: number): string {
  return new Intl.NumberFormat('fr-FR', { maximumFractionDigits: Number.isInteger(quantity) ? 0 : 6 }).format(quantity);
}

interface PositionsTableProps {
  positions: StockPosition[];
  quotes: Record<string, StockQuote>;
  accounts?: EnrichedAccount[];
  transactions?: Transaction[];
  showCash?: boolean;
  showHistory?: boolean;
  groupByAccount?: boolean;
  fxRates?: FxRateMap;
}

export function PositionsTable({
  positions,
  quotes,
  accounts = [],
  transactions = [],
  showCash = true,
  showHistory = true,
  groupByAccount = false,
  fxRates = {},
}: PositionsTableProps) {
  const [showClosedPositions, setShowClosedPositions] = useState(false);
  const closedSymbols = useMemo(
    () => Array.from(new Set(transactions.filter((t) => t.type === 'SELL' && t.stock_symbol).map((t) => (t.stock_symbol as string).toUpperCase()))),
    [transactions]
  );
  const closedNames = useInstrumentNames(closedSymbols);
  const closedName = (symbol: string) => closedNames[symbol.toUpperCase()] ?? symbol;

  // Comptes du scope pouvant détenir des positions.
  const stockAccounts = useMemo(() => {
    return accounts.filter(accountSupportsPositions);
  }, [accounts]);

  // Calculer le cash disponible sur les comptes PEA/CTO (utiliser calculatedCash si disponible)
  const cashBalance = useMemo(() => {
    return stockAccounts.reduce((sum, a) => sum + (a.calculatedCash ?? 0), 0);
  }, [stockAccounts]);

  const cashByCurrency = useMemo(() => {
    const buckets: Record<string, number> = {};
    for (const account of stockAccounts) {
      for (const [currency, amount] of Object.entries(account.calculatedCashByCurrency ?? {})) {
        buckets[currency] = (buckets[currency] ?? 0) + amount;
      }
    }
    return buckets;
  }, [stockAccounts]);

  const cashBalanceLabel = formatCurrencyBreakdown(cashByCurrency);

  const accountById = useMemo(() => {
    const map = new Map<string, EnrichedAccount>();
    accounts.forEach(a => map.set(a.id, a));
    return map;
  }, [accounts]);

  // Cash par compte (si on regroupe par compte) - sinon une seule ligne agrégée.
  const cashAccounts = useMemo(() => {
    return stockAccounts.filter(a => (a.calculatedCash ?? 0) > 0);
  }, [stockAccounts]);

  // Calculer les positions clôturées à partir des transactions
  // Une position fermée = des ventes ont eu lieu, et soit:
  // - Le symbole n'a plus de position ouverte (vendu totalement)
  // - OU il y a eu des cycles d'achat/vente complets dans le passé
  const closedPositions = useMemo(() => {
    // Grouper les transactions par compte+symbole pour ne pas mélanger les positions de comptes différents
    const positionHistory = new Map<string, {
      key: string;
      accountId: string;
      symbol: string;
      name: string;
        closedTrades: Array<{
          buyQty: number;
          buyTotal: number;
          sellQty: number;
          sellTotal: number;
          sellDate: string;
          currency: string;
        }>;
    }>();

    // Trier les transactions par date pour suivre les cycles
    const sortedTransactions = [...transactions]
      .filter(t => t.stock_symbol && isPositionType(t.type))
      .sort(compareTransactionSequence);

    // Pour chaque (compte, symbole), calculer les positions vendues
    const runningPositions = new Map<string, { qty: number; totalCost: number }>();

    sortedTransactions.forEach(t => {
      const symbol = t.stock_symbol!.toUpperCase();
      const accountId = t.account_id;
      const currency = (t.currency ?? 'EUR').toUpperCase();
      const key = `${accountId}:${symbol}:${currency}`;
      const qty = t.quantity || 0;
      const amount = t.amount || 0;

      if (!positionHistory.has(key)) {
        positionHistory.set(key, { key, accountId, symbol, name: symbol, closedTrades: [] });
      }

      const running = runningPositions.get(key) || { qty: 0, totalCost: 0 };

      if (t.type === 'BUY') {
        running.qty += qty;
        running.totalCost += amount;
        runningPositions.set(key, running);
      } else if (t.type === 'TRANSFER_IN') {
        // Coût = prix de revient transmis (amount est la valeur de marché du jour).
        running.qty += qty;
        running.totalCost += qty * (t.price_per_unit || 0);
        runningPositions.set(key, running);
      } else if (t.type === 'TRANSFER_OUT') {
        // Sortie au PRU : aucune plus-value réalisée, la quantité et son coût quittent le compte.
        const avg = running.qty > 0 ? running.totalCost / running.qty : 0;
        const outQty = Math.min(qty, running.qty);
        running.qty -= outQty;
        running.totalCost -= outQty * avg;
        runningPositions.set(key, running);
      } else if (t.type === 'SELL') {
        const avgBuyPrice = running.qty > 0 ? running.totalCost / running.qty : 0;
        const sellQty = Math.min(qty, running.qty);

        if (sellQty > 0) {
          positionHistory.get(key)!.closedTrades.push({
            buyQty: sellQty,
            buyTotal: sellQty * avgBuyPrice,
            sellQty: sellQty,
            sellTotal: amount,
            sellDate: t.date,
            currency,
          });

          running.qty -= sellQty;
          running.totalCost -= sellQty * avgBuyPrice;
          runningPositions.set(key, running);
        }
      }
    });

    const closed: ClosedPosition[] = [];
    positionHistory.forEach((data) => {
      if (data.closedTrades.length > 0) {
        const totalBought = data.closedTrades.reduce((sum, t) => sum + t.buyQty, 0);
        const totalBuyAmount = data.closedTrades.reduce((sum, t) => sum + t.buyTotal, 0);
        const totalSold = data.closedTrades.reduce((sum, t) => sum + t.sellQty, 0);
        const totalSellAmount = data.closedTrades.reduce((sum, t) => sum + t.sellTotal, 0);
        const lastSellDate = data.closedTrades[data.closedTrades.length - 1].sellDate;
        const currency = data.closedTrades[data.closedTrades.length - 1].currency;

        const avgBuyPrice = totalBought > 0 ? totalBuyAmount / totalBought : 0;
        const avgSellPrice = totalSold > 0 ? totalSellAmount / totalSold : 0;
        const realizedGain = totalSellAmount - totalBuyAmount;
        const realizedGainPercent = totalBuyAmount > 0 ? (realizedGain / totalBuyAmount) * 100 : 0;
        // Conversion EUR au taux du jour de chaque vente : permet d'agréger les
        // gains réalisés multi-devises (USD/USDC) en une seule plus-value cohérente.
        const realizedGainInBase = data.closedTrades.reduce((sum, t) => {
          const tradeGain = t.sellTotal - t.buyTotal;
          return sum + convertToBase(tradeGain, t.currency, t.sellDate, fxRates);
        }, 0);

        const account = accountById.get(data.accountId);
        closed.push({
          key: data.key,
          symbol: data.symbol,
          name: data.name,
          accountId: data.accountId,
          accountName: account?.name ?? '—',
          accountType: account?.type ?? '',
          currency,
          totalBought,
          totalSold,
          avgBuyPrice,
          avgSellPrice,
          realizedGain,
          realizedGainInBase,
          realizedGainPercent,
          lastSellDate,
          stillHeld: (runningPositions.get(data.key)?.qty ?? 0) > 1e-9,
        });
      }
    });

    return closed.sort((a, b) => b.lastSellDate.localeCompare(a.lastSellDate));
  }, [transactions, accountById, fxRates]);

  // Calculer les totaux. On somme en EUR (base) pour rester cohérent quand
  // les positions / cash mélangent plusieurs devises (USD, USDC, …).
  const today = new Date().toISOString().slice(0, 10);
  let totalValue = 0;
  positions.forEach((position) => {
    const quote = quotes[position.symbol];
    const currentPrice = quote?.price ?? position.average_price;
    const valueCurrency = (quote?.currency ?? position.currency ?? 'EUR').toUpperCase();
    totalValue += convertToBase(position.quantity * currentPrice, valueCurrency, today, fxRates);
  });

  // Cash déjà sommé en EUR via stockAccounts.calculatedCashInBase quand dispo.
  const cashBalanceInBase = useMemo(() => {
    return stockAccounts.reduce((sum, a) => sum + (a.calculatedCashInBase ?? a.calculatedCash ?? 0), 0);
  }, [stockAccounts]);
  const totalWithCash = totalValue + (showCash ? cashBalanceInBase : 0);

  // Total des gains réalisés en EUR (chaque trade FX-converti à sa date de vente).
  const totalRealizedGain = closedPositions.reduce((sum, p) => sum + p.realizedGainInBase, 0);

  if (positions.length === 0 && closedPositions.length === 0 && cashBalance === 0) {
    return (
      <div className="text-center py-8 sm:py-12 bg-white dark:bg-zinc-900 rounded-xl border border-zinc-200 dark:border-zinc-800">
        <BarChart2 className="mx-auto h-10 w-10 sm:h-12 sm:w-12 text-zinc-400" />
        <h3 className="mt-3 sm:mt-4 text-base sm:text-lg font-medium text-zinc-900 dark:text-zinc-100">
          Aucune position
        </h3>
        <p className="mt-1 sm:mt-2 text-sm text-zinc-500 dark:text-zinc-400">
          Ajoutez des titres à votre portefeuille
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3 sm:space-y-4">
      {/* Cash disponible */}
      {showCash && cashBalance > 0 && (
        groupByAccount && cashAccounts.length > 1 ? (
          <div className="grid gap-2 sm:grid-cols-2">
            {cashAccounts.map((acc) => {
              const accStocksValueInBase = acc.calculatedStocksValueInBase ?? positions
                .filter(p => p.account_id === acc.id)
                .reduce((sum, p) => {
                  const quote = quotes[p.symbol];
                  const quoteCurrency = (quote?.currency ?? p.currency ?? 'EUR').toUpperCase();
                  return sum + convertToBase(p.quantity * (quote?.price ?? p.average_price), quoteCurrency, today, fxRates);
                }, 0);
              const accTotalInBase = acc.calculatedTotalValueInBase
                ?? ((acc.calculatedCashInBase ?? acc.calculatedCash ?? 0) + accStocksValueInBase);
              return (
                <div key={acc.id} className="bg-white dark:bg-zinc-900 rounded-xl border border-zinc-200 dark:border-zinc-800 p-3 sm:p-4">
                  <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300 uppercase tracking-wide mb-2">
                    {acc.name} <span className="text-[10px] opacity-70 normal-case">({getAccountTypeLabel(acc.type)})</span>
                  </p>
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-0">
                    <div className="flex items-center gap-2 sm:gap-3">
                      <div className="p-1.5 sm:p-2 bg-emerald-100 dark:bg-emerald-900/30 rounded-lg">
                        <Wallet className="h-4 w-4 sm:h-5 sm:w-5 text-emerald-600" />
                      </div>
                      <div>
                        <p className="text-xs sm:text-sm text-zinc-500 dark:text-zinc-400">Liquidités</p>
                        <p className="text-lg sm:text-xl font-bold text-zinc-900 dark:text-zinc-100">
                          {formatCurrencyBreakdown(acc.calculatedCashByCurrency, acc.currency)}
                        </p>
                      </div>
                    </div>
                    <div className="text-left sm:text-right pl-8 sm:pl-0">
                      <p className="text-xs sm:text-sm text-zinc-500 dark:text-zinc-400">Total compte</p>
                      <p className="text-lg sm:text-xl font-bold text-zinc-900 dark:text-zinc-100">
                        {accStocksValueInBase === 0
                          ? formatCurrencyBreakdown(acc.calculatedCashByCurrency, acc.currency)
                          : formatCurrency(accTotalInBase)}
                      </p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="bg-white dark:bg-zinc-900 rounded-xl border border-zinc-200 dark:border-zinc-800 p-3 sm:p-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-0">
              <div className="flex items-center gap-2 sm:gap-3">
                <div className="p-1.5 sm:p-2 bg-emerald-100 dark:bg-emerald-900/30 rounded-lg">
                  <Wallet className="h-4 w-4 sm:h-5 sm:w-5 text-emerald-600" />
                </div>
                <div>
                  <p className="text-xs sm:text-sm text-zinc-500 dark:text-zinc-400">Liquidités</p>
                  <p className="text-lg sm:text-xl font-bold text-zinc-900 dark:text-zinc-100">
                    {cashBalanceLabel}
                  </p>
                </div>
              </div>
              <div className="text-left sm:text-right pl-8 sm:pl-0">
                <p className="text-xs sm:text-sm text-zinc-500 dark:text-zinc-400">Total portefeuille</p>
                <p className="text-lg sm:text-xl font-bold text-zinc-900 dark:text-zinc-100">
                  {totalValue === 0 ? cashBalanceLabel : formatCurrency(totalWithCash)}
                </p>
              </div>
            </div>
          </div>
        )
      )}

      {/* Titres vendus (historique des ventes) */}
      {showHistory && closedPositions.length > 0 && (
        <div className="bg-white dark:bg-zinc-900 rounded-xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          <button
            type="button"
            onClick={() => setShowClosedPositions(!showClosedPositions)}
            aria-expanded={showClosedPositions}
            className="w-full px-3 sm:px-4 py-2.5 sm:py-3 bg-zinc-50 dark:bg-zinc-800/50 border-b border-zinc-200 dark:border-zinc-700 flex items-center justify-between gap-3 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
          >
            <div className="flex min-w-0 items-center gap-2">
              <History className="h-4 w-4 shrink-0 text-zinc-500" aria-hidden="true" />
              <div className="min-w-0">
                <h3 className="font-semibold text-sm sm:text-base text-zinc-900 dark:text-zinc-100">
                  Titres vendus <span className="font-normal text-zinc-500">({closedPositions.length})</span>
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  {showClosedPositions ? 'Masquer le détail' : 'Voir le détail des ventes'}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2 sm:gap-3">
              <div className="text-right">
                <p className="text-[11px] sm:text-xs text-zinc-500 dark:text-zinc-400">
                  {totalRealizedGain >= 0 ? 'Plus-value réalisée' : 'Moins-value réalisée'}
                </p>
                <p className={`font-semibold text-sm sm:text-base tabular-nums ${totalRealizedGain >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                  {formatSignedCurrency(totalRealizedGain)}
                </p>
              </div>
              {showClosedPositions ? (
                <ChevronUp className="h-4 w-4 sm:h-5 sm:w-5 text-zinc-400" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-4 w-4 sm:h-5 sm:w-5 text-zinc-400" aria-hidden="true" />
              )}
            </div>
          </button>

          {showClosedPositions && (() => {
            // Construire les groupes pour le rendu
            const groups: Array<{ accountId: string | null; accountName: string; accountType: string; items: ClosedPosition[] }> = [];
            if (groupByAccount) {
              const byAcc = new Map<string, ClosedPosition[]>();
              closedPositions.forEach(p => {
                const arr = byAcc.get(p.accountId) ?? [];
                arr.push(p);
                byAcc.set(p.accountId, arr);
              });
              byAcc.forEach((items, accId) => {
                groups.push({ accountId: accId, accountName: items[0].accountName, accountType: items[0].accountType, items });
              });
            } else {
              groups.push({ accountId: null, accountName: '', accountType: '', items: closedPositions });
            }
            const uniqueAccountIds = new Set(closedPositions.map(p => p.accountId));
            const showAccountCol = !groupByAccount && uniqueAccountIds.size > 1;
            const colSpan = showAccountCol ? 7 : 6;
            const gainClass = (value: number) => (value >= 0 ? 'text-emerald-600' : 'text-red-600');
            const stillHeldBadge = (
              <span className="ml-1.5 inline-flex items-center rounded-full border border-zinc-200 dark:border-zinc-700 px-1.5 py-px text-[10px] font-medium text-zinc-600 dark:text-zinc-300 align-middle">
                Encore détenu
              </span>
            );

            return (
              <>
                <p className="px-3 sm:px-4 py-2 text-xs text-zinc-500 dark:text-zinc-400 border-b border-zinc-100 dark:border-zinc-800">
                  Titres vendus en totalité ou en partie. Plus-value réalisée = montant des ventes − prix de revient moyen (PRU) des titres vendus.
                  {' '}Le total est converti en euros au cours du jour de chaque vente.
                </p>

                {/* Version mobile: cartes */}
                <div className="sm:hidden">
                  {groups.map((group) => (
                    <div key={`grp-m-${group.accountId ?? 'all'}`}>
                      {group.accountId && (
                        <div className="px-3 py-2 bg-zinc-50 dark:bg-zinc-800/50 border-b border-zinc-200 dark:border-zinc-800">
                          <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300 uppercase tracking-wide">
                            {group.accountName} <span className="text-[10px] opacity-70 normal-case">({getAccountTypeLabel(group.accountType)})</span>
                          </p>
                        </div>
                      )}
                      {group.items.map((pos) => (
                        <div key={pos.key} className="border-b border-zinc-100 dark:border-zinc-800 p-3 space-y-2.5">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <p className="font-semibold text-zinc-900 dark:text-zinc-100 truncate">{closedName(pos.symbol)}</p>
                              <p className="text-xs text-zinc-500">
                                {pos.symbol}
                                {pos.stillHeld && stillHeldBadge}
                              </p>
                              {showAccountCol && (
                                <p className="text-[10px] text-zinc-500 mt-0.5">
                                  {pos.accountName} <span className="opacity-70">({getAccountTypeLabel(pos.accountType)})</span>
                                </p>
                              )}
                            </div>
                            <div className="text-right shrink-0">
                              <p className="text-[11px] text-zinc-500">{pos.realizedGain >= 0 ? 'Plus-value' : 'Moins-value'}</p>
                              <p className={`font-semibold tabular-nums ${gainClass(pos.realizedGain)}`}>
                                {formatSignedCurrency(pos.realizedGain, pos.currency)}
                              </p>
                              <p className={`text-xs tabular-nums ${gainClass(pos.realizedGain)}`}>
                                {formatPercent(pos.realizedGainPercent)}
                              </p>
                            </div>
                          </div>
                          <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
                            <div>
                              <dt className="text-zinc-500">Prix moyen d’achat</dt>
                              <dd className="font-medium text-zinc-900 dark:text-zinc-100 tabular-nums">{formatCurrency(pos.avgBuyPrice, pos.currency)}</dd>
                            </div>
                            <div>
                              <dt className="text-zinc-500">Prix moyen de vente</dt>
                              <dd className="font-medium text-zinc-900 dark:text-zinc-100 tabular-nums">{formatCurrency(pos.avgSellPrice, pos.currency)}</dd>
                            </div>
                            <div>
                              <dt className="text-zinc-500">Quantité vendue</dt>
                              <dd className="font-medium text-zinc-900 dark:text-zinc-100 tabular-nums">{formatQuantity(pos.totalSold)}</dd>
                            </div>
                            <div>
                              <dt className="text-zinc-500">Dernière vente</dt>
                              <dd className="font-medium text-zinc-900 dark:text-zinc-100 tabular-nums">{new Date(pos.lastSellDate).toLocaleDateString('fr-FR')}</dd>
                            </div>
                          </dl>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>

                {/* Version desktop: tableau */}
                <div className="hidden sm:block overflow-x-auto">
                  <table className="w-full">
                    <thead>
                      <tr className="bg-zinc-50 dark:bg-zinc-800/50 text-left">
                        <th className="py-2 sm:py-3 px-3 sm:px-4 text-xs sm:text-sm font-semibold text-zinc-600 dark:text-zinc-400">
                          Titre
                        </th>
                        {showAccountCol && (
                          <th className="py-2 sm:py-3 px-3 sm:px-4 text-xs sm:text-sm font-semibold text-zinc-600 dark:text-zinc-400">
                            Compte
                          </th>
                        )}
                        <th className="py-2 sm:py-3 px-3 sm:px-4 text-xs sm:text-sm font-semibold text-zinc-600 dark:text-zinc-400 text-right">
                          Qté vendue
                        </th>
                        <th className="py-2 sm:py-3 px-3 sm:px-4 text-xs sm:text-sm font-semibold text-zinc-600 dark:text-zinc-400 text-right">
                          Prix moyen d’achat
                        </th>
                        <th className="py-2 sm:py-3 px-3 sm:px-4 text-xs sm:text-sm font-semibold text-zinc-600 dark:text-zinc-400 text-right">
                          Prix moyen de vente
                        </th>
                        <th className="py-2 sm:py-3 px-3 sm:px-4 text-xs sm:text-sm font-semibold text-zinc-600 dark:text-zinc-400 text-right">
                          Dernière vente
                        </th>
                        <th className="py-2 sm:py-3 px-3 sm:px-4 text-xs sm:text-sm font-semibold text-zinc-600 dark:text-zinc-400 text-right">
                          Plus-value réalisée
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {groups.map((group) => (
                        <React.Fragment key={`grp-d-${group.accountId ?? 'all'}`}>
                          {group.accountId && (
                            <tr className="bg-zinc-100 dark:bg-zinc-800/70">
                              <td colSpan={colSpan} className="py-2 px-3 sm:px-4">
                                <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300 uppercase tracking-wide">
                                  {group.accountName} <span className="text-[10px] opacity-70 normal-case">({getAccountTypeLabel(group.accountType)})</span>
                                </span>
                              </td>
                            </tr>
                          )}
                          {group.items.map((pos) => (
                            <tr key={pos.key} className="border-b border-zinc-100 dark:border-zinc-800">
                              <td className="py-2 sm:py-3 px-3 sm:px-4">
                                <p className="font-medium text-sm text-zinc-900 dark:text-zinc-100">{closedName(pos.symbol)}</p>
                                <p className="text-xs text-zinc-500">
                                  {pos.symbol}
                                  {pos.stillHeld && stillHeldBadge}
                                </p>
                              </td>
                              {showAccountCol && (
                                <td className="py-2 sm:py-3 px-3 sm:px-4">
                                  <div className="text-xs">
                                    <p className="font-medium text-zinc-700 dark:text-zinc-300">{pos.accountName}</p>
                                    <p className="text-[10px] text-zinc-500">{getAccountTypeLabel(pos.accountType)}</p>
                                  </div>
                                </td>
                              )}
                              <td className="py-2 sm:py-3 px-3 sm:px-4 text-right text-sm tabular-nums text-zinc-900 dark:text-zinc-100">
                                {formatQuantity(pos.totalSold)}
                              </td>
                              <td className="py-2 sm:py-3 px-3 sm:px-4 text-right text-sm tabular-nums text-zinc-900 dark:text-zinc-100">
                                {formatCurrency(pos.avgBuyPrice, pos.currency)}
                              </td>
                              <td className="py-2 sm:py-3 px-3 sm:px-4 text-right text-sm tabular-nums text-zinc-900 dark:text-zinc-100">
                                {formatCurrency(pos.avgSellPrice, pos.currency)}
                              </td>
                              <td className="py-2 sm:py-3 px-3 sm:px-4 text-right text-xs sm:text-sm tabular-nums text-zinc-500 dark:text-zinc-400">
                                {new Date(pos.lastSellDate).toLocaleDateString('fr-FR')}
                              </td>
                              <td className={`py-2 sm:py-3 px-3 sm:px-4 text-right font-semibold text-sm tabular-nums ${gainClass(pos.realizedGain)}`}>
                                {formatSignedCurrency(pos.realizedGain, pos.currency)}
                                <span className="block text-xs font-normal">
                                  {formatPercent(pos.realizedGainPercent)}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </React.Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            );
          })()}
        </div>
      )}
    </div>
  );
}
