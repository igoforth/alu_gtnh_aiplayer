import { describeFailure } from './errors.ts'
import type { LlmErrorKind } from './errors.ts'
import type { ChatGptAccount } from './chatgpt-account.ts'
import { textOf } from './messages.ts'
import { createClient } from './registry.ts'
import type { ProviderConfig, UsageRecord, UserPart } from './types.ts'

/**
 * A small 32×32 image (white background with a red square in the middle, PNG): used to test whether the model accepts
 * images.
 */
const TEST_PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAMUlEQVR4nGP4T2PAMGrBqAVD2II7cnIkoVELRi0YtWDUglELhqcF1AKjFoxaMAQsAABNEQ+XVFsaWwAAAABJRU5ErkJggg=='

export interface TestConnectionResult {
  ok: boolean
  durationMs: number
  /** On success: the model name the server reports and the beginning of the reply. */
  model?: string
  reply?: string
  /**
   * This test included a small image (the model is marked "can see images"). If the API doesn't accept images the
   * test fails, and the reason holds the API's own words.
   */
  withPicture?: boolean
  /** On failure: why. */
  error?: { kind: LlmErrorKind | 'unknown'; status?: number; message: string }
}

/**
 * Sends a minimal request, for the panel's "Test connection" button. No retries.
 * The output limit, extraBody and so on are this config's own settings, so what gets tested is the combination of
 * parameters that will really be used.
 * When the config is marked "can see images", the request includes a tiny image: if the model can't in fact take
 * images, it shows here instead of only when it is at work.
 */
export async function testConnection(
  config: ProviderConfig,
  opts: { fetch?: typeof fetch; signal?: AbortSignal; onUsage?: (record: UsageRecord) => void; chatgptAccount?: ChatGptAccount } = {},
): Promise<TestConnectionResult> {
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const picture = config.vision === true ? { withPicture: true } : {}
  const content: UserPart[] = [{ type: 'text', text: 'Reply with the single word: pong' }]
  if (config.vision === true) content.push({ type: 'image', image: { label: 'a small test picture', mediaType: 'image/png', data: TEST_PICTURE } })
  try {
    const client = createClient(config, { ...opts, retry: false })
    const result = await client.generate({
      system: '',
      messages: [{ role: 'user', content }],
      tools: [],
      ...(opts.signal ? { signal: opts.signal } : {}),
    })
    return {
      ok: true,
      durationMs: elapsed(),
      model: result.model,
      reply: textOf(result.message.content).slice(0, 200),
      ...picture,
    }
  } catch (e) {
    return { ok: false, durationMs: elapsed(), error: describeFailure(e), ...picture }
  }
}
