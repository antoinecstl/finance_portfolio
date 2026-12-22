# Synchronisation automatique des comptes crypto

Décembre 2026. Objectif : l'utilisateur colle une adresse (ou une clé
publique étendue de Ledger) ou branche une plateforme d'échange avec une clé
API en lecture seule ; Fi-Hub récupère seul tout l'historique puis les
nouvelles opérations, sans ressaisie.

## Décisions

- **Type « transfert »** (`TRANSFER_IN` / `TRANSFER_OUT`, migration
  `20261207_transfer_transactions.sql`) : une crypto reçue ou envoyée bouge
  la quantité, jamais le cash. Entrant : prix de revient = PRU d'origine si le
  transfert vient d'un autre compte de l'utilisateur, sinon cours du jour ;
  `amount` = valeur du jour (apport pour la performance). Sortant : sortie au
  PRU, sans plus-value réalisée.
- **Monnaies stables = cash** : USDC, USDT, DAI, FDUSD, BUSD sont des
  devises du compte (comme aujourd'hui) : une réception d'USDC est un dépôt,
  un achat de BTC en USDT un achat payé en USDT.
- **Free et Pro** : synchro ouverte à tous ; Free limité à une connexion
  (`maxConnections` dans `lib/plans.ts`) et à la limite de transactions du
  plan.
- **Plateformes** : Binance, Coinbase, Kraken, Bitpanda. **Blockchains** :
  Bitcoin (adresse ou xpub/ypub/zpub : toutes les adresses du compte Ledger),
  Ethereum et réseaux EVM (Arbitrum, Base, Optimism, Polygon, BNB Chain),
  Solana.

## Modèle de données (`20261207_b_account_connections.sql`)

- `account_connections` : une source rattachée à un compte Fi-Hub (un Ledger =
  un compte avec plusieurs connexions : xpub Bitcoin, adresse Ethereum,
  adresse Solana). Identifiant public (adresse, xpub) en clair ; état,
  dernière synchro, curseur, dernière erreur. RLS : le propriétaire lit et
  supprime.
- `account_connection_secrets` : clés API des plateformes, chiffrées
  (AES-256-GCM, clé `CONNECTIONS_ENCRYPTION_KEY`), lisibles par le seul rôle
  serveur. Jamais renvoyées au navigateur.
- `transactions.external_id` (+ index unique par compte) et
  `transactions.connection_id` : une opération synchronisée n'est jamais
  insérée deux fois ; retirer une connexion peut retirer ses opérations.
- `sync_insert_transactions` : insertion par le serveur (service role) pour
  le compte d'un utilisateur, doublons ignorés, limite Free vérifiée.

## Moteur (`lib/sync`)

1. La source renvoie des mouvements bruts (`RawMovement`) : achat/vente,
   dépôt/retrait, conversion, transfert, récompense, frais.
2. Normalisation en transactions : actif → ticker de valorisation
   (`BTC-USD`), monnaies stables → cash, cours historique pour valoriser les
   transferts et récompenses (jetons sans cours ignorés, comptés en remarque).
3. Transferts entre comptes de l'utilisateur : un envoi depuis une plateforme
   et la réception sur le Ledger (même actif, quantité à 2 % près, ±2 jours)
   sont rapprochés ; la réception reprend le PRU du compte d'origine.
4. Historique incomplet (la source ne remonte pas au début) : un solde
   d'ouverture est ajouté à la première date plutôt que de rejeter la synchro.
5. Insertion idempotente, curseur mis à jour, état de la connexion.

Insertion : `sync_insert_transactions` valide la séquence du compte une
seule fois par lot (le déclencheur différé, qui rejoue le compte à chaque
ligne, est sauté pour ce compte dans la même transaction) ; le retrait d'une
connexion avec ses opérations passe par `sync_delete_connection`.

Historique long : les plateformes parcourues par fenêtres de dates (Binance,
Kraken) rendent un début chronologique complet et un curseur ; l'interface
relance la synchro tant que `complete` vaut false.

Déclenchement : à l'ajout, bouton « Synchroniser », tâche quotidienne
(`/api/cron/sync-connections`, `CRON_SECRET`). Région Vercel européenne pour
les routes de synchro (l'API Binance refuse les serveurs américains).

## Sources

| Source | Accès | Données |
| --- | --- | --- |
| Bitcoin | mempool.space, secours blockstream.info (publics) | transactions par adresse ; xpub dérivée localement (BIP32, P2WPKH / P2SH-P2WPKH / P2PKH / P2TR, écart de 20 adresses) |
| EVM | Etherscan API v2 (`ETHERSCAN_API_KEY`) | transactions natives, internes, jetons ERC-20 d'une liste fermée (pas de jetons d'hameçonnage) |
| Solana | Helius (`HELIUS_API_KEY`) | transactions enrichies : SOL et jetons SPL d'une liste fermée |
| Binance | clé + secret (HMAC) | dépôts, retraits, ordres, conversions, achats par carte, récompenses |
| Kraken | clé + clé privée (HMAC-SHA512) | grand livre (toutes les écritures) |
| Coinbase | clé CDP (JWT) | transactions par portefeuille |
| Bitpanda | clé API | transactions crypto et fiat, ordres |

## Solde réel des portefeuilles (décembre 2026)

Les adresses (Bitcoin, xpub, EVM, Solana) lisent aussi leur solde réel à
chaque synchro : solde natif et `balanceOf()` des jetons suivis déjà reçus
(EVM, via Etherscan), comptes de jetons (Solana), soldes confirmés des
adresses (Bitcoin). Ce solde est la référence de la quantité détenue :

- après l'historique, une ligne d'ajustement par actif et par mois
  (« Ajustement au solde réel ») rapproche la quantité du compte du solde ;
  elle est mise à jour à chaque synchro du mois, retirée si l'historique
  suffit. Couvre le rendement des jetons à quantité croissante (stETH), les
  frais oubliés, un historique incomplet, sans calcul de récompenses ;
- la comparaison porte sur l'actif, pas sur le ticker : les lignes BTC-EUR et
  BTC-USD sont additionnées et gardent chacune leur prix de revient ; une
  baisse est répartie sur les lignes sans qu'aucune ne passe sous zéro ;
- un actif déjà saisi à la main sur le compte n'est pas réimporté depuis
  l'historique : les saisies et leur prix de revient restent, le solde réel
  recale la quantité ;
- plusieurs adresses sur un même compte : la référence est la somme de leurs
  soldes ; un actif aussi alimenté par une plateforme n'est pas recalé ;
- stETH, wstETH, cbETH, mSOL, JitoSOL sont des actifs distincts, valorisés à
  leur propre cours (seuls les équivalents 1:1 comme WETH ou WBTC sont fondus
  dans l'actif d'origine).

## Limites connues

- Binance n'a pas d'export de tous les ordres : les paires lues sont celles
  des actifs vus (dépôts, retraits, soldes, conversions) et d'une liste
  d'actifs courants, contre USDT, USDC, FDUSD, EUR, BTC, ETH, BNB, BUSD.
- Un échange sur un DEX apparaît comme un achat (une sortie et une entrée
  dans la même transaction) ; prêts, liquidité et ponts ne sont pas suivis.
- Coinbase : les mouvements internes (staking, coffres, emballage d'actifs)
  sont ignorés ; un achat par carte sans portefeuille en euros apparaît comme
  une réception valorisée au cours du jour.

- Frais de réseau payés en crypto : sortie de la quantité correspondante
  (transfert sortant « frais de réseau »).
- Jetons hors liste, NFT, DeFi (prêts, liquidité) : ignorés et signalés.
- Une plateforme qui limite l'historique (fenêtres de 90 jours) est parcourue
  par fenêtres à la première synchro ; au-delà, un solde d'ouverture.
