// The Agent SDK, loaded when a Claude Code session is first started and not with the adapter's module: a brain
// that runs without the SDK installed starts as usual, and only using Claude Code fails, saying what is missing.

import { LlmError } from './errors.ts'
import type { QueryFn } from './claude-code.ts'
import { errorText } from '../util.ts'

let loading: Promise<QueryFn> | undefined

/** The SDK's query(). When loading fails it is tried again on the next use. */
export function sdkQuery(): Promise<QueryFn> {
  loading ??= import('@anthropic-ai/claude-agent-sdk').then(
    (sdk): QueryFn => sdk.query,
    (e) => {
      loading = undefined
      throw new LlmError('bad_request', `the Claude Agent SDK (@anthropic-ai/claude-agent-sdk) could not be loaded, so Claude Code cannot be used: ${errorText(e)}`, { cause: e })
    },
  )
  return loading
}
