import { describe, expect, it } from 'vitest'
import { MT19937, mulberry32 } from '../random.ts'

describe('MT19937', () => {
  it('reproduces numpy RandomState(42).random_sample()', () => {
    const rng = new MT19937(42)
    // np.random.RandomState(42).random_sample(4)
    expect([rng.random(), rng.random(), rng.random(), rng.random()]).toEqual([
      0.3745401188473625, 0.9507143064099162, 0.7319939418114051, 0.5986584841970366,
    ])
  })
})

describe('mulberry32', () => {
  it('is deterministic and in [0, 1)', () => {
    const a = mulberry32(7)
    const b = mulberry32(7)
    for (let i = 0; i < 1000; i++) {
      const v = a()
      expect(v).toBe(b())
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThan(1)
    }
    expect(mulberry32(8)()).not.toBe(mulberry32(7)())
  })
})
