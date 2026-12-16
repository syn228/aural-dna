import { describe, expect, it } from 'vitest'
import { compareCodePoints, encodeGenres } from '../encode.ts'

describe('encodeGenres', () => {
  it('multi-hot encodes against a sorted vocabulary', () => {
    const { matrix, vocab } = encodeGenres([
      { genres: ['rock', 'indie rock'] },
      { genres: ['jazz'] },
      { genres: ['rock', 'jazz', 'rock'] }, // duplicates count once
      { genres: [] },
    ])
    expect(vocab).toEqual(['indie rock', 'jazz', 'rock'])
    expect(matrix.map(r => Array.from(r))).toEqual([
      [1, 0, 1],
      [0, 1, 0],
      [0, 1, 1],
      [0, 0, 0],
    ])
  })

  it('sorts like Python (by code point, not UTF-16 unit)', () => {
    // '😀' (U+1F600) sorts after '�' in Python; JS's default sort puts it first
    expect(['😀', '�', 'r&b', 'R&B', 'pop'].sort(compareCodePoints)).toEqual([
      'R&B', 'pop', 'r&b', '�', '😀',
    ])
    expect(compareCodePoints('pop', 'pop rock')).toBeLessThan(0)
    expect(compareCodePoints('pop', 'pop')).toBe(0)
  })
})
