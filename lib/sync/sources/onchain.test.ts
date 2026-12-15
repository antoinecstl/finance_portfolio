import { describe, expect, it } from 'vitest';
import { EVM_CHAINS, evmLegs } from './evm';
import { solanaLegs } from './solana';
import { legsToMovements } from '../swaps';

const ME = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const ETH = EVM_CHAINS[0];

describe('evmLegs', () => {
  it('reads ETH in, ETH out with gas, tokens, and drops unknown tokens', () => {
    const ignored = new Set<string>();
    const legs = evmLegs(
      ETH,
      ME,
      [
        { hash: 'h1', blockNumber: '1', timeStamp: '1700000000', from: OTHER, to: ME, value: '1500000000000000000' },
        { hash: 'h2', blockNumber: '2', timeStamp: '1700000100', from: ME, to: OTHER, value: '500000000000000000', gasUsed: '21000', gasPrice: '10000000000' },
      ],
      [],
      [
        { hash: 'h3', blockNumber: '3', timeStamp: '1700000200', from: OTHER, to: ME, value: '250000000', contractAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', tokenDecimal: '6' },
        { hash: 'h4', blockNumber: '4', timeStamp: '1700000300', from: OTHER, to: ME, value: '1', contractAddress: '0xdeadbeef00000000000000000000000000000000', tokenDecimal: '18' },
      ],
      ignored,
    );
    expect(legsToMovements(legs)).toEqual([
      expect.objectContaining({ kind: 'in', id: '1:h1', asset: 'ETH', quantity: 1.5 }),
      expect.objectContaining({ kind: 'out', id: '1:h2', asset: 'ETH', quantity: 0.5, fee: { asset: 'ETH', quantity: 0.00021 } }),
      expect.objectContaining({ kind: 'in', id: '1:h3', asset: 'USDC', quantity: 250 }),
    ]);
    expect(ignored.size).toBe(1);
  });

  it('turns a DEX swap into a trade', () => {
    const legs = evmLegs(
      ETH,
      ME,
      [{ hash: 's', blockNumber: '5', timeStamp: '1700000400', from: ME, to: OTHER, value: '0', gasUsed: '100000', gasPrice: '20000000000' }],
      [{ hash: 's', blockNumber: '5', timeStamp: '1700000400', from: OTHER, to: ME, value: '400000000000000000' }],
      [{ hash: 's', blockNumber: '5', timeStamp: '1700000400', from: ME, to: OTHER, value: '1000000000', contractAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', tokenDecimal: '6' }],
      new Set(),
    );
    expect(legsToMovements(legs)).toEqual([
      expect.objectContaining({ kind: 'trade', side: 'buy', asset: 'ETH', quantity: 0.4, quoteAsset: 'USDC', quoteQuantity: 1000, fee: { asset: 'ETH', quantity: 0.002 } }),
    ]);
  });
});

describe('solanaLegs', () => {
  it('nets native and token transfers and charges the fee once', () => {
    const legs = solanaLegs(
      'ME',
      [
        { signature: 'a', timestamp: 1_700_000_000, fee: 5000, feePayer: 'OTHER', nativeTransfers: [{ fromUserAccount: 'OTHER', toUserAccount: 'ME', amount: 2_000_000_000 }] },
        {
          signature: 'b', timestamp: 1_700_000_100, fee: 5000, feePayer: 'ME',
          tokenTransfers: [
            { fromUserAccount: 'ME', toUserAccount: 'POOL', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', tokenAmount: 100 },
            { fromUserAccount: 'POOL', toUserAccount: 'ME', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', tokenAmount: 150 },
            { fromUserAccount: 'SCAM', toUserAccount: 'ME', mint: 'Scam111111111111111111111111111111111111111', tokenAmount: 1e6 },
          ],
        },
      ],
      new Set(),
    );
    expect(legsToMovements(legs)).toEqual([
      expect.objectContaining({ kind: 'in', id: 'a', asset: 'SOL', quantity: 2, fee: null }),
      expect.objectContaining({ kind: 'trade', id: 'b', asset: 'JUP', quantity: 150, quoteAsset: 'USDC', quoteQuantity: 100, fee: { asset: 'SOL', quantity: 0.000005 } }),
    ]);
  });
});

describe('real balances', () => {
  it('reads balanceOf results and builds the call', async () => {
    const { toUnits, balanceOfCall } = await import('./evm');
    expect(balanceOfCall('0xAbC0000000000000000000000000000000000dEf')).toBe('0x70a08231000000000000000000000000abc0000000000000000000000000000000000def');
    // 1,0125 stETH (18 décimales) renvoyé en hexadécimal par eth_call.
    expect(toUnits(`0x${(BigInt(10125) * BigInt(10) ** BigInt(14)).toString(16)}`, 18)).toBeCloseTo(1.0125, 12);
    expect(toUnits('0x', 6)).toBe(0);
    expect(toUnits('2500000', 6)).toBe(2.5);
  });

  it('maps stETH and wstETH to their own assets, never to ETH', () => {
    const tokens = EVM_CHAINS[0].tokens;
    expect(tokens['0xae7ab96520de3a18e5e111b5eaab095312d7fe84']).toBe('STETH');
    expect(tokens['0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0']).toBe('WSTETH');
  });

  it('sums Solana token accounts of followed mints', async () => {
    const { solanaBalances } = await import('./solana');
    const account = (mint: string, amount: string, decimals: number) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount, decimals } } } } } });
    expect(solanaBalances(2_500_000_000, [
      account('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', '12500000', 6),
      account('mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', '1000000000', 9),
      account('Scam111111111111111111111111111111111111111', '999', 0),
    ])).toEqual({ SOL: 2.5, USDC: 12.5, MSOL: 1 });
  });
});
