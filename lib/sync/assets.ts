// Actifs des sources de synchronisation : monnaies (fiat et stables, traitées
// comme du cash du compte) et cryptos (positions valorisées par un ticker).

/** Monnaies fiat et stables : cash du compte, jamais une position. */
const CASH_ASSETS = new Set(['EUR', 'USD', 'GBP', 'CHF', 'USDC', 'USDT', 'DAI', 'FDUSD', 'BUSD', 'TUSD', 'PYUSD', 'EURC', 'USDS']);

// Codes propres aux plateformes → code courant.
const ALIASES: Record<string, string> = {
  XBT: 'BTC', XXBT: 'BTC', XETH: 'ETH', XXDG: 'DOGE', XDG: 'DOGE', XXRP: 'XRP', XXLM: 'XLM', XLTC: 'LTC', XXMR: 'XMR', XETC: 'ETC', XZEC: 'ZEC',
  ZEUR: 'EUR', ZUSD: 'USD', ZGBP: 'GBP', ZCHF: 'CHF',
  // Versions « emballées » 1:1 d'un actif : même ligne que l'actif.
  WETH: 'ETH', WBTC: 'BTC', CBBTC: 'BTC', WSOL: 'SOL', WBNB: 'BNB', ETH2: 'ETH',
  'USDC.E': 'USDC', 'USDT.E': 'USDT', MATIC: 'POL',
  // Jetons de staking liquide (stETH, wstETH, cbETH, mSOL, JitoSOL) : actifs
  // distincts, valorisés à leur propre cours (leur quantité ou leur valeur
  // évolue sans transaction), jamais fondus dans l'ETH ou le SOL.
};

/** Code normalisé d'un actif : majuscules, alias de plateforme, suffixes de staking retirés (Kraken « DOT.S »). */
export function normalizeAsset(raw: string): string {
  let code = raw.trim().toUpperCase();
  code = code.replace(/\.(S|M|F|P|B)$/, '').replace(/^LD(?=[A-Z]{2,})/, ''); // Kraken staking, Binance « LDBTC » (Earn)
  return ALIASES[code] ?? code;
}

export function isCashAsset(asset: string): boolean {
  return CASH_ASSETS.has(normalizeAsset(asset));
}

/**
 * Ticker de valorisation d'une crypto. Les positions crypto suivent le ticker
 * « -USD » du fournisseur de cours, quelle que soit la devise de paiement.
 */
export function cryptoTicker(asset: string): string {
  return `${normalizeAsset(asset)}-USD`;
}

/** Ticker de cours dans une devise : BTC en EUR → BTC-EUR (cotation directe du fournisseur). */
export function pricingTicker(asset: string, currency: string): string {
  const quote = ['EUR', 'GBP', 'CHF'].includes(currency.toUpperCase()) ? currency.toUpperCase() : 'USD';
  return `${normalizeAsset(asset)}-${quote}`;
}
