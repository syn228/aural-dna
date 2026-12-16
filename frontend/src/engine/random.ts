/**
 * Seeded pseudo-random number generators.
 *
 * - `MT19937` reproduces numpy's legacy `RandomState(seed)` stream
 *   (`random_sample`, `uniform`, `choice` with p) bit for bit, so KMeans
 *   draws the same random numbers as scikit-learn's `random_state=42` (the
 *   seeds it picks can still differ where rounding breaks a tie: kmeans.ts).
 * - `mulberry32` is a small, fast generator for everything else (UMAP).
 */

const N = 624
const M = 397

export class MT19937 {
  private readonly mt = new Uint32Array(N)
  private index = N + 1

  constructor(seed: number) {
    // init_genrand(): numpy's RandomState(int) seeding
    const mt = this.mt
    mt[0] = seed >>> 0
    for (let i = 1; i < N; i++) {
      const prev = mt[i - 1] ^ (mt[i - 1] >>> 30)
      mt[i] = (Math.imul(1812433253, prev) + i) >>> 0
    }
    this.index = N
  }

  private twist(): void {
    const mt = this.mt
    for (let i = 0; i < N; i++) {
      const y = (mt[i] & 0x80000000) | (mt[(i + 1) % N] & 0x7fffffff)
      let v = mt[(i + M) % N] ^ (y >>> 1)
      if (y & 1) v ^= 0x9908b0df
      mt[i] = v >>> 0
    }
    this.index = 0
  }

  nextUint32(): number {
    if (this.index >= N) this.twist()
    let y = this.mt[this.index++]
    y ^= y >>> 11
    y ^= (y << 7) & 0x9d2c5680
    y ^= (y << 15) & 0xefc60000
    y ^= y >>> 18
    return y >>> 0
  }

  /** A double in [0, 1) with 53 random bits, as numpy's `random_sample()`. */
  random(): number {
    const a = this.nextUint32() >>> 5
    const b = this.nextUint32() >>> 6
    return (a * 67108864 + b) / 9007199254740992
  }
}

/** mulberry32: a tiny 32-bit-state generator returning doubles in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Standard normal sample (Box-Muller) from a uniform generator. */
export function gaussian(random: () => number): number {
  let u = 0
  while (u === 0) u = random()
  const v = random()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}
