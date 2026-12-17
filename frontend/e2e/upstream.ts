/**
 * Fake Spotify, Last.fm and OpenAI for the end-to-end run, installed as the
 * server process's global fetch (the API's deps().fetch looks it up per
 * call). Each answers after a simulated latency, so the run also measures
 * how the app behaves with realistic upstream delays:
 *
 *   Spotify ~300 ms per call · Last.fm ~250 ms per call ·
 *   OpenAI ~3.5 s per 10-artist tag chunk · labels streamed over ~3.5 s
 *
 * Any other outbound request fails the run: nothing real is ever called.
 */

export const LATENCY = { spotify: 300, lastfm: 250, openaiTags: 3500, openaiLabels: 3500 }

const FAMILIES: Record<string, string[][]> = {
  rap: [['hip hop', 'conscious hip hop', 'jazz rap'], ['hip hop', 'trap', 'southern hip hop'], ['hip hop', 'boom bap', 'east coast hip hop']],
  soul: [['r&b', 'neo soul', 'soul'], ['r&b', 'alternative r&b', 'soul'], ['soul', 'funk', 'r&b']],
  indie: [['indie rock', 'post-punk', 'garage rock'], ['indie rock', 'indie pop', 'jangle pop'], ['indie rock', 'shoegaze', 'dream pop']],
  electronic: [['electronic', 'techno', 'house'], ['electronic', 'idm', 'ambient'], ['electronic', 'house', 'disco']],
  pop: [['pop', 'synth pop', 'dance pop'], ['pop', 'electropop', 'art pop'], ['pop', 'dance pop', 'disco']],
  jazz: [['jazz', 'hard bop', 'bebop'], ['jazz', 'cool jazz', 'modal jazz'], ['jazz', 'jazz fusion', 'soul jazz']],
  folk: [['folk', 'indie folk', 'singer-songwriter'], ['folk', 'americana', 'country'], ['folk', 'chamber folk', 'singer-songwriter']],
  metal: [['metal', 'heavy metal', 'hard rock'], ['metal', 'alternative metal', 'nu metal'], ['metal', 'progressive metal', 'doom metal']],
}
const WORDS_A = ['Velvet', 'Neon', 'Hollow', 'Silver', 'Paper', 'Crimson', 'Quiet', 'Golden', 'Static', 'Electric', 'Lunar', 'Wild']
const WORDS_B = ['Owls', 'Harbours', 'Engines', 'Gardens', 'Wolves', 'Satellites', 'Rivers', 'Ghosts', 'Lanterns', 'Tigers']

export interface FakeArtist {
  name: string
  genres: string[]
  /** Last.fm knows this artist well enough (else the LLM tags it). */
  onLastfm: boolean
}

export interface FakeTrack {
  id: string
  name: string
  artist: FakeArtist
}

export interface FakeUser {
  id: string
  displayName: string
  /** Top tracks per time range, 50 each, overlapping as real ones do. */
  ranges: Record<'short_term' | 'medium_term' | 'long_term', FakeTrack[]>
  /** /me answers 403, as for an account not on the app's allowlist. */
  blocked?: boolean
}

/** ~70 artists in 8 genre families; `seed` gives a different set of names. */
export function makeArtists(seed: number, count = 70): FakeArtist[] {
  const families = Object.values(FAMILIES)
  return Array.from({ length: count }, (_, i) => {
    const family = families[i % families.length]
    const n = seed * count + i
    return {
      name: `${WORDS_A[n % WORDS_A.length]} ${WORDS_B[Math.floor(n / WORDS_A.length) % WORDS_B.length]} ${n}`,
      genres: family[Math.floor(i / families.length) % family.length],
      onLastfm: i % 10 < 7, // 70% on Last.fm, the rest need the LLM
    }
  })
}

/** 120 distinct tracks across the three ranges (150 fetched), by the given artists. */
export function makeUser(id: string, displayName: string, artists: FakeArtist[], blocked = false): FakeUser {
  const tracks: FakeTrack[] = Array.from({ length: 120 }, (_, i) => ({
    id: `${id}Track${String(i).padStart(3, '0')}`.replace(/[^A-Za-z0-9]/g, ''),
    name: `Song ${i + 1}`,
    artist: artists[i % artists.length],
  }))
  return {
    id,
    displayName,
    blocked,
    ranges: { short_term: tracks.slice(0, 50), medium_term: tracks.slice(35, 85), long_term: tracks.slice(70, 120) },
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export interface UpstreamLog {
  host: string
  path: string
  at: number
}

export class FakeUpstreams {
  users = new Map<string, FakeUser>()
  artists = new Map<string, FakeArtist>()
  log: UpstreamLog[] = []
  unexpected: string[] = []
  /** OpenAI calls so far: genre-tag chunks and label requests. */
  tagCalls = 0
  labelCalls = 0
  private realFetch = globalThis.fetch

  addUser(user: FakeUser): void {
    this.users.set(user.id, user)
    for (const range of Object.values(user.ranges)) for (const t of range) this.artists.set(t.artist.name, t.artist)
  }

  install(): void {
    globalThis.fetch = (input, init) => this.handle(new Request(input instanceof Request ? input : String(input), init))
  }

  uninstall(): void {
    globalThis.fetch = this.realFetch
  }

  count(host: string, pathPrefix = ''): number {
    return this.log.filter(l => l.host === host && l.path.startsWith(pathPrefix)).length
  }

  private userFor(request: Request): FakeUser | undefined {
    const token = request.headers.get('authorization')?.replace(/^Bearer at-/, '')
    return token ? this.users.get(token) : undefined
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    this.log.push({ host: url.host, path: url.pathname, at: Date.now() })
    switch (url.host) {
      case 'accounts.spotify.com':
        return this.spotifyAccounts(request)
      case 'api.spotify.com':
        return this.spotifyApi(request, url)
      case 'ws.audioscrobbler.com':
        return this.lastfm(url)
      case 'api.openai.com':
        return this.openai(request)
      default:
        this.unexpected.push(`${request.method} ${url.origin}${url.pathname}`)
        throw new TypeError(`e2e: unexpected outbound request to ${url.host}`)
    }
  }

  private async spotifyAccounts(request: Request): Promise<Response> {
    await sleep(LATENCY.spotify)
    const form = new URLSearchParams(await request.text())
    const user = form.get('grant_type') === 'authorization_code' ? form.get('code')?.replace(/^code-/, '') : form.get('refresh_token')?.replace(/^rt-/, '')
    if (!user || !this.users.has(user)) return json({ error: 'invalid_grant' }, 400)
    return json({ access_token: `at-${user}`, refresh_token: `rt-${user}`, expires_in: 3600, token_type: 'Bearer', scope: 'user-top-read' })
  }

  private async spotifyApi(request: Request, url: URL): Promise<Response> {
    await sleep(LATENCY.spotify)
    const user = this.userFor(request)
    if (!user) return json({ error: { status: 401, message: 'Invalid access token' } }, 401)
    if (user.blocked) return json({ error: { status: 403, message: 'User not registered in the Developer Dashboard' } }, 403)
    if (url.pathname === '/v1/me') return json({ id: user.id, display_name: user.displayName })
    if (url.pathname === '/v1/me/top/tracks') {
      const range = url.searchParams.get('time_range') as keyof FakeUser['ranges']
      const items = (user.ranges[range] ?? []).map(t => ({
        id: t.id,
        name: t.name,
        artists: [{ id: `artist${t.artist.name.replace(/\W/g, '')}`, name: t.artist.name }],
        album: {
          name: `${t.name} (album)`,
          images: [640, 300, 64].map(w => ({ url: `https://i.scdn.co/image/${t.id}${w}`, width: w, height: w })),
        },
        external_urls: { spotify: `https://open.spotify.com/track/${t.id}` },
      }))
      return json({ items })
    }
    return json({ error: { status: 404, message: 'Not found' } }, 404)
  }

  private async lastfm(url: URL): Promise<Response> {
    await sleep(LATENCY.lastfm)
    const artist = this.artists.get(url.searchParams.get('artist') ?? '')
    if (!artist?.onLastfm) return json({ error: 6, message: 'The artist you supplied could not be found' })
    const tag = [
      ...artist.genres.map((name, i) => ({ name, count: 100 - i * 20 })),
      { name: 'seen live', count: 40 },
      { name: 'favourites', count: 15 },
    ]
    return json({ toptags: { tag, '@attr': { artist: artist.name } } })
  }

  private async openai(request: Request): Promise<Response> {
    const body = (await request.json()) as { stream?: boolean; messages: { role: string; content: string }[] }
    const user = body.messages.find(m => m.role === 'user')?.content ?? ''
    if (user.startsWith('Return genres for these artists')) {
      this.tagCalls++
      await sleep(LATENCY.openaiTags)
      const names = JSON.parse(user.slice(user.indexOf('\n') + 1)) as string[]
      const content = JSON.stringify(Object.fromEntries(names.map(n => [n, this.artists.get(n)?.genres ?? []])))
      return json({
        id: 'chatcmpl-e2e',
        object: 'chat.completion',
        created: 0,
        model: 'gpt-4o-mini',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    }
    if (user.startsWith('Label the following sonic clusters')) {
      this.labelCalls++
      // { "<cluster_id>": { top_genres, ... } }
      const clusters = JSON.parse(user.slice(user.indexOf('\n') + 1)) as Record<string, { top_genres: string[] }>
      const labels = Object.fromEntries(
        Object.entries(clusters).map(([id, c]) => [
          id,
          {
            label: `${title(c.top_genres[0] ?? 'Eclectic')} ${['Night Owls', 'Dreamers', 'Pilgrims', 'Architects', 'Drifters', 'Loyalists', 'Explorers', 'Romantics'][Number(id) % 8]}`,
            description: `You keep coming back to ${c.top_genres.slice(0, 2).join(' and ')}. It's a corner of your taste with its own mood.`,
          },
        ]),
      )
      return streamedCompletion(JSON.stringify(labels), LATENCY.openaiLabels)
    }
    return json({ error: { message: 'e2e: unknown prompt' } }, 400)
  }
}

const title = (s: string) => s.replace(/\b\w/g, c => c.toUpperCase())

/** A chat completion streamed as SSE: the content in ~12 pieces spread over `totalMs`. */
function streamedCompletion(content: string, totalMs: number): Response {
  const encoder = new TextEncoder()
  const pieces = 12
  const size = Math.ceil(content.length / pieces)
  const event = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-e2e', object: 'chat.completion.chunk', created: 0, model: 'gpt-4o-mini', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(event({ role: 'assistant', content: '' })))
      for (let i = 0; i < content.length; i += size) {
        await sleep(totalMs / pieces)
        controller.enqueue(encoder.encode(event({ content: content.slice(i, i + size) })))
      }
      controller.enqueue(encoder.encode(event({}, 'stop')))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}
