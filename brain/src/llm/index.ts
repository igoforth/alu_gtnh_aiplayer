// The entry point of the model call layer. Layers above import only from here.

export type {
  Adapter,
  AdapterDeps,
  AdapterOptionInfo,
  AssistantMessage,
  AssistantPart,
  GenerateRequest,
  GenerateResult,
  ImageAttachment,
  ImagePart,
  InputTransformation,
  LlmClient,
  Message,
  OpaquePart,
  ProviderConfig,
  RemoteModel,
  StopReason,
  TextPart,
  ToolCallPart,
  ToolResultPart,
  ToolSpec,
  Usage,
  UsageRecord,
  UserMessage,
  UserPart,
} from './types.ts'
export { LlmError, isLlmError } from './errors.ts'
export type { LlmErrorKind } from './errors.ts'
export { withRetry } from './retry.ts'
export type { RetryOptions } from './retry.ts'
export { ADAPTERS, createClient, isProviderKind, listAdapters, listRemoteModels } from './registry.ts'
export type { AdapterInfo, CreateClientOptions, ProviderKind, RemoteModelsResult } from './registry.ts'
export { ChatGptAccount, NOTICE_VERSION, chatGptAccount, useChatGptAccount } from './chatgpt-account.ts'
export type { ChatGptAccountStatus, LoginView } from './chatgpt-account.ts'
export { ChatGptAuthError } from './chatgpt-auth.ts'
export { AntigravityAccount } from './antigravity-account.ts'
export type { AntigravityStatus } from './antigravity-account.ts'
export { ClaudeCodeAccount } from './claude-code-account.ts'
export type { ClaudeCodeStatus } from './claude-code-account.ts'
export { USAGE_URL } from './chatgpt.ts'
export { testConnection } from './test-connection.ts'
export type { TestConnectionResult } from './test-connection.ts'
export { countImages, imagePlaceholder, isAnthropicThinkingPart, keepLatestImages, stripAnthropicThinking, textOf, withContent, withoutImages } from './messages.ts'
