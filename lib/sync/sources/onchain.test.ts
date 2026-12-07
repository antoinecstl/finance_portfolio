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
