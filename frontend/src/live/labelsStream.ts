/**
 * Reads /api/labels' NDJSON stream: calls onLabel for each archetype name as
 * it arrives. Resolves with whether the server had to use fallback names.
 */
import { apiFetch } from './api.ts'

export interface StreamedLabel {
  cluster_id: number
  label: string
  description: string
  source: 'cache' | 'llm' | 'fallback'
}

export async function streamLabels(
  body: unknown,
  onLabel: (label: StreamedLabel) => void,
  signal?: AbortSignal,
): Promise<{ fallback: boolean }> {
  const response = await apiFetch('/api/labels', { method: 'POST', json: body, signal, timeoutMs: 90_000 })
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let fallback = false
  const handle = (line: string) => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    if (msg.type === 'label') onLabel(msg as StreamedLabel)
    else if (msg.type === 'done') fallback = Boolean(msg.fallback)
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (value) buffer += decoder.decode(value, { stream: true })
    let nl: number
    while ((nl = buffer.indexOf('\n')) >= 0) {
      handle(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
    }
    if (done) break
  }
  handle(buffer + decoder.decode())
  return { fallback }
}
