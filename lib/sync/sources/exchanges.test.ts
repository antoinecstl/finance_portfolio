import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { krakenLegs, krakenSignature } from './kraken';
import { coinbaseJwt, coinbaseLegs, coinbaseSigningKey } from './coinbase';
import { bitpandaLegs } from './bitpanda';
import { legsToMovements } from '../swaps';

describe('kraken', () => {
  it('signs requests like the documentation example', () => {
    const secret = 'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==';
    const body = 'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25';
    expect(krakenSignature('/0/private/AddOrder', body, '1616492376594', secret)).toBe('4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==');
  });

  it('pairs trade entries, skips staking moves, keeps rewards', () => {
    const e = (id: string, refid: string, type: string, asset: string, amount: string, fee = '0', subtype = '') => ({ id, refid, time: 1_700_000_000, type, subtype, asset, amount, fee });
    const movements = legsToMovements(krakenLegs([
      e('L1', 'D1', 'deposit', 'ZEUR', '1000.0000'),
      e('L2', 'T1', 'trade', 'ZEUR', '-500.0000', '1.3000'),
      e('L3', 'T1', 'trade', 'XXBT', '0.0100000000'),
      e('L4', 'S1', 'transfer', 'DOT', '-10', '0', 'spottostaking'),
      e('L5', 'S2', 'transfer', 'DOT.S', '10', '0', 'stakingfromspot'),
      e('L6', 'R1', 'staking', 'DOT.S', '0.05'),
      e('L7', 'W1', 'withdrawal', 'XXBT', '-0.0050000000', '0.0001'),
    ]));
    expect(movements).toEqual([
      expect.objectContaining({ kind: 'in', id: 'L1', asset: 'EUR', quantity: 1000 }),
      expect.objectContaining({ kind: 'trade', id: 'trade:T1', asset: 'BTC', quantity: 0.01, quoteAsset: 'EUR', quoteQuantity: 500, fee: { asset: 'ZEUR', quantity: 1.3 } }),
      expect.objectContaining({ kind: 'in', id: 'L6', asset: 'DOT', quantity: 0.05, reward: true }),
      expect.objectContaining({ kind: 'out', id: 'L7', asset: 'BTC', quantity: 0.005, fee: { asset: 'XXBT', quantity: 0.0001 } }),
    ]);
  });
});

describe('coinbase', () => {
  it('signs a verifiable ES256 token for the request', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ format: 'pem', type: 'sec1' }).toString();
    const signing = coinbaseSigningKey({ apiKey: 'organizations/o/apiKeys/k', apiSecret: pem.replace(/\n/g, '\\n') });
    const token = coinbaseJwt(signing, 'GET', '/v2/accounts', 1_700_000_000);
    const [h, p, s] = token.split('.');
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toMatchObject({ sub: 'organizations/o/apiKeys/k', iss: 'cdp', uri: 'GET api.coinbase.com/v2/accounts', exp: 1_700_000_120 });
    expect(verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))).toBe(true);
  });

  it('accepts Ed25519 keys', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
    const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const signing = coinbaseSigningKey({ apiKey: 'key-id', apiSecret: Buffer.concat([seed, pub]).toString('base64') });
    const [h, p, s] = coinbaseJwt(signing, 'GET', '/v2/accounts').split('.');
    expect(verify(null, Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url'))).toBe(true);
  });

  it('pairs both sides of a buy and reads rewards and sends', () => {
    const tx = (id: string, type: string, amount: string, currency: string, extra = {}) => ({ id, type, status: 'completed', amount: { amount, currency }, created_at: '2026-01-01T10:00:00Z', ...extra });
    const movements = legsToMovements(coinbaseLegs([
      tx('a', 'buy', '0.01', 'BTC', { buy: { id: 'B1' } }),
      tx('b', 'buy', '-505.00', 'EUR', { buy: { id: 'B1' } }),
      tx('c', 'staking_reward', '0.001', 'ETH'),
      tx('d', 'send', '-0.0051', 'BTC', { network: { transaction_fee: { amount: '0.0001', currency: 'BTC' } } }),
      tx('e', 'staking_transfer', '-1', 'ETH'),
      tx('f', 'buy', '1', 'SOL', { status: 'pending' }),
    ]));
    expect(movements).toEqual([
      expect.objectContaining({ kind: 'trade', id: 'buy:B1', asset: 'BTC', quantity: 0.01, quoteAsset: 'EUR', quoteQuantity: 505 }),
      expect.objectContaining({ kind: 'in', id: 'c', asset: 'ETH', reward: true }),
      expect.objectContaining({ kind: 'out', id: 'd', asset: 'BTC', fee: { asset: 'BTC', quantity: 0.0001 } }),
    ]);
    expect((movements[2] as { quantity: number }).quantity).toBeCloseTo(0.005);
  });
});

describe('bitpanda', () => {
  it('reads trades, deposits and fiat transfers', () => {
    const time = { date_iso8601: '2026-01-01T10:00:00+01:00' };
    const unknown = new Set<string>();
    const movements = legsToMovements(bitpandaLegs(
      new Map([['1', 'BTC']]),
      new Map([['1', 'EUR']]),
      [{ id: 't1', attributes: { status: 'finished', type: 'buy', cryptocoin_id: '1', fiat_id: '1', amount_fiat: '100', amount_cryptocoin: '0.002', time } }],
      [
        { id: 'w1', attributes: { type: 'withdrawal', status: 'finished', in_or_out: 'outgoing', amount: '0.001', fee: '0.00001', cryptocoin_id: '1', time } },
        { id: 'w2', attributes: { type: 'buy', status: 'finished', in_or_out: 'incoming', amount: '0.002', cryptocoin_id: '1', time } },
        { id: 'w3', attributes: { type: 'deposit', status: 'finished', in_or_out: 'incoming', amount: '1', cryptocoin_id: '99', time } },
      ],
      [{ id: 'f1', attributes: { type: 'deposit', status: 'finished', in_or_out: 'incoming', amount: '100', fiat_id: '1', time } }],
      unknown,
    ));
    expect(movements.map(m => [m.kind, m.id])).toEqual([['trade', 'trade:t1'], ['out', 'wtx:w1'], ['in', 'ftx:f1']]);
    expect([...unknown]).toEqual(['99']);
  });
});
