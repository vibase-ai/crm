import { describe, expect, it } from 'vitest'
import { base64Decode, base64Encode, hexDecode, hexEncode, hmac, timingSafeEqual } from './index.js'

const b64 = (h: string) => Buffer.from(h, 'hex').toString('base64')

// API1093 group 2: the helpers of a verify callback, against the RFC vectors.
describe('API1093 D33 hmac', () => {
  const vectors: Array<{ rfc: string; algorithm: 'SHA-256' | 'SHA-1'; key: Uint8Array; data: string; mac: string }> = [
    {
      rfc: '4231 case 1',
      algorithm: 'SHA-256',
      key: new Uint8Array(20).fill(0x0b),
      data: 'Hi There',
      mac: 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7',
    },
    {
      rfc: '4231 case 2',
      algorithm: 'SHA-256',
      key: new TextEncoder().encode('Jefe'),
      data: 'what do ya want for nothing?',
      mac: '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    },
    {
      rfc: '2202 case 1',
      algorithm: 'SHA-1',
      key: new Uint8Array(20).fill(0x0b),
      data: 'Hi There',
      mac: 'b617318655057264e28bc0b6fb378c8ef146be00',
    },
    {
      rfc: '2202 case 2',
      algorithm: 'SHA-1',
      key: new TextEncoder().encode('Jefe'),
      data: 'what do ya want for nothing?',
      mac: 'effcdf6ae5eb2fa2d27416d5f184df9c259a7c79',
    },
  ]
  for (const v of vectors) {
    it(`RFC ${v.rfc}, ${v.algorithm}: hex and base64`, async () => {
      expect(await hmac(v.algorithm, v.key, v.data, 'hex')).toBe(v.mac)
      expect(await hmac(v.algorithm, v.key, v.data, 'base64')).toBe(b64(v.mac))
    })
  }
  it('takes a string key and string or byte data alike', async () => {
    const a = await hmac('SHA-256', 'Jefe', 'what do ya want for nothing?', 'hex')
    const b = await hmac(
      'SHA-256',
      new TextEncoder().encode('Jefe'),
      new TextEncoder().encode('what do ya want for nothing?'),
      'hex',
    )
    expect(a).toBe(b)
    expect(a).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843')
  })
})

describe('API1093 D33 timingSafeEqual', () => {
  it('is true for equal strings and equal bytes', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true)
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true)
    expect(timingSafeEqual('', '')).toBe(true)
  })
  it('is false on a length mismatch, either way round, even when one is a prefix of the other', () => {
    expect(timingSafeEqual('abc', 'abcd')).toBe(false)
    expect(timingSafeEqual('abcd', 'abc')).toBe(false)
    expect(timingSafeEqual('', 'a')).toBe(false)
  })
  it('is false on a one-byte difference at the first, the middle and the last position', () => {
    expect(timingSafeEqual('abcdef', 'xbcdef')).toBe(false)
    expect(timingSafeEqual('abcdef', 'abxdef')).toBe(false)
    expect(timingSafeEqual('abcdef', 'abcdex')).toBe(false)
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false)
  })
})

describe('API1093 D33 hex and base64', () => {
  it('round-trips and refuses what is not the encoding', () => {
    const bytes = new Uint8Array([0, 1, 254, 255, 16])
    expect(hexEncode(bytes)).toBe('0001feff10')
    expect(hexDecode('0001FEFF10')).toEqual(bytes)
    expect(hexDecode('abc')).toBeNull()
    expect(hexDecode('zz')).toBeNull()
    expect(base64Encode(bytes)).toBe(Buffer.from(bytes).toString('base64'))
    expect(base64Decode(base64Encode(bytes))).toEqual(bytes)
    expect(base64Decode('abc')).toBeNull()
    expect(base64Decode('ab!d')).toBeNull()
    expect(base64Decode('')).toEqual(new Uint8Array(0))
  })
})
