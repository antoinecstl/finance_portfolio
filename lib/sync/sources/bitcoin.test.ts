import { describe, expect, it } from 'vitest';
import { bitcoinMovements, deriveAddress, parseExtendedKey, validateBitcoinAddress } from './bitcoin';

// Vecteurs BIP84 / BIP49 / BIP44 (phrase « abandon … about »), compte 0.
const ZPUB = 'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
const YPUB = 'ypub6Ww3ibxVfGzLrAH1PNcjyAWenMTbbAosGNB6VvmSEgytSER9azLDWCxoJwW7Ke7icmizBMXrzBx9979FfaHxHcrArf3zbeJJJUZPf663zsP';
const XPUB = 'xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj';

describe('bitcoin keys', () => {
  it('derives the documented first addresses', () => {
    expect(deriveAddress(parseExtendedKey(ZPUB).key, 'p2wpkh', 0, 0)).toBe('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
    expect(deriveAddress(parseExtendedKey(YPUB).key, 'p2sh-p2wpkh', 0, 0)).toBe('37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf');
    expect(deriveAddress(parseExtendedKey(XPUB).key, 'p2pkh', 0, 0)).toBe('1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA');
  });

  it('refuses private keys and garbage', () => {
    expect(() => parseExtendedKey('xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi')).toThrow();
    expect(() => parseExtendedKey('zpubnotakey')).toThrow();
  });

  it('validates addresses with their checksum', () => {
    expect(validateBitcoinAddress('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')).toBe(true);
    expect(validateBitcoinAddress('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyv')).toBe(false);
  });
});

describe('bitcoinMovements', () => {
  const me = new Set(['A', 'B']);
  const tx = (txid: string, vin: Array<[string, number]>, vout: Array<[string, number]>, fee: number) => ({
    txid,
    status: { confirmed: true, block_time: 1_700_000_000 },
    fee,
    vin: vin.map(([a, v]) => ({ prevout: { scriptpubkey_address: a, value: v } })),
    vout: vout.map(([a, v]) => ({ scriptpubkey_address: a, value: v })),
  });

  it('reads receptions, sends with fee, and internal moves', () => {
    const movements = bitcoinMovements(
      [
        tx('t1', [['X', 200_000]], [['A', 150_000], ['X', 49_000]], 1_000),
        tx('t2', [['A', 150_000]], [['Y', 100_000], ['B', 49_500]], 500),
        tx('t3', [['B', 49_500]], [['A', 49_000]], 500),
      ],
      me,
      'Bitcoin',
    );
    expect(movements).toEqual([
      expect.objectContaining({ kind: 'in', id: 't1', asset: 'BTC', quantity: 0.0015, fee: null }),
      expect.objectContaining({ kind: 'out', id: 't2', asset: 'BTC', quantity: 0.001, fee: { asset: 'BTC', quantity: 0.000005 } }),
      expect.objectContaining({ kind: 'out', id: 't3:fee-only', quantity: 0, fee: { asset: 'BTC', quantity: 0.000005 } }),
    ]);
  });
});
