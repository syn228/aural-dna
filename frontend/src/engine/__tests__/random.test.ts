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

  it('stays on numpy\'s stream after the 624-word state is regenerated', () => {
    // Each draw takes two 32-bit words, so draws 313+ come from regenerated
    // states (words 624+). Reference: np.random.RandomState(42).random_sample(1000)
    const rng = new MT19937(42)
    const draws = Array.from({ length: 1000 }, () => rng.random())
    expect(draws[311]).toBe(0.07845638134226596) // words 622-623, last of the first state
    expect(draws[312]).toBe(0.02535074341545751) // words 624-625, first after regeneration
    expect(draws[999]).toBe(0.44600577295795574) // the 1000th draw (words 1998-1999)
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
