import { describe, expect, it } from 'vitest'
import { getConfig } from '../../api/_lib/config.ts'
import { LIMITS, checkLimit, rateLimitAddress } from '../../api/_lib/limits.ts'
import { makeSession, req, useApiTestContext } from './helpers.ts'
import { ownerKey } from '../../api/_lib/session.ts'

const ctx = useApiTestContext()

describe('rate-limit addresses', () => {
  it('counts IPv6 clients by their /64 and IPv4 clients by address', () => {
    expect(rateLimitAddress('203.0.113.7')).toBe('203.0.113.7')
    expect(rateLimitAddress('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64')
    expect(rateLimitAddress('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64')
    expect(rateLimitAddress('[2001:db8:1:2::7]')).toBe('2001:db8:1:2::/64')
    expect(rateLimitAddress('2001:db8:1:3::7')).toBe('2001:db8:1:3::/64')
    expect(rateLimitAddress('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
    expect(rateLimitAddress('64:ff9b::192.0.2.33')).toBe('64:ff9b:0:0::/64')
    expect(rateLimitAddress('::1')).toBe('0:0:0:0::/64')
    // IPv4-mapped IPv6 is the IPv4 address
    expect(rateLimitAddress('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(rateLimitAddress('::FFFF:cb00:7107')).toBe('203.0.113.7')
    expect(rateLimitAddress('unknown')).toBe('unknown')
  })

  it('shares one per-IP limit across a /64', async () => {
    const hit = (ip: string) => checkLimit('library', req('GET', '/', { headers: { 'x-forwarded-for': ip } }), getConfig(), null)
    for (let i = 0; i < LIMITS.library.perIp; i++) expect((await hit(`2001:db8:1:2::${(i + 1).toString(16)}`)).allowed).toBe(true)
    expect((await hit('2001:db8:1:2:ffff::1')).allowed).toBe(false)
    expect((await hit('2001:db8:1:3::1')).allowed).toBe(true)
    expect((await hit('203.0.113.9')).allowed).toBe(true)
    expect(ctx.repo.rateLimits.size).toBe(3)
  })
})

describe('per-owner and per-IP limits', () => {
  const owner = (uid: string) => ownerKey(getConfig(), makeSession(ctx, { uid }))
  const hit = (uid: string | null, ip = '203.0.113.7') =>
    checkLimit('library', req('GET', '/', { headers: { 'x-forwarded-for': ip } }), getConfig(), uid ? owner(uid) : null)

  it('count both or neither: a user over their own limit does not use up the IP’s', async () => {
    const { perOwner, perIp } = LIMITS.library
    for (let i = 0; i < perOwner; i++) expect((await hit('greedy')).allowed).toBe(true)
    // greedy is refused from now on, however often they try...
    for (let i = 0; i < perIp; i++) expect((await hit('greedy')).allowed).toBe(false)
    // ...and everyone else behind the same IP still has the rest of its budget
    let others = 0
    for (let i = 0; i < perIp; i++) if ((await hit(`neighbour-${i}`)).allowed) others++
    expect(others).toBe(perIp - perOwner)
    expect((await hit('someone-else')).allowed).toBe(false) // the IP is now full
  })

  it('says how long to wait when either refuses', async () => {
    for (let i = 0; i < LIMITS.library.perOwner; i++) await hit('alice')
    const refused = await hit('alice')
    expect(refused.allowed).toBe(false)
    expect(refused.retryAfter).toBeGreaterThan(0)
    expect(refused.retryAfter).toBeLessThanOrEqual(LIMITS.library.windowSeconds)
  })
})
