import { describe, expect, it } from 'vitest';
import { detectAddress, shortIdentifier } from './address';

describe('detectAddress', () => {
  it('recognises each kind of identifier', () => {
    expect(detectAddress('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')?.kind).toBe('btc_address');
    expect(detectAddress('bitcoin:BC1QCR8TE4KR609GCAWUTMRZA0J4XV80JY8Z306FYU?amount=1')).toMatchObject({ kind: 'btc_address', identifier: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu' });
    expect(detectAddress('1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA')?.kind).toBe('btc_address');
    expect(detectAddress('zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs')?.kind).toBe('btc_xpub');
    expect(detectAddress(' 0xAbC0000000000000000000000000000000000dEf ')).toMatchObject({ kind: 'evm_address', identifier: '0xabc0000000000000000000000000000000000def' });
    expect(detectAddress('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM')?.kind).toBe('sol_address');
  });

  it('rejects anything else', () => {
    expect(detectAddress('abandon abandon abandon')).toBeNull();
    expect(detectAddress('0x123')).toBeNull();
    expect(detectAddress('')).toBeNull();
  });

  it('shortens long identifiers', () => {
    expect(shortIdentifier('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')).toBe('bc1qcr…6fyu');
  });
});
