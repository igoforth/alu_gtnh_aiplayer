// What the two lines and the helpers have in common: one bot has one body, one memory, one feedback book and one daily
// token limit, and the tools reach them in the same way whichever of the three calls.

import type { BridgeApi } from '../bridge/api.ts'
import type { DesignWorkspace } from '../design/index.ts'
import type { PackData } from '../packdata/index.ts'
import type { PlannerWorkspace } from '../planner/workspace.ts'
import type { ActivityLog } from '../store/activity-log.ts'
import type { ChatLog } from '../store/chat-log.ts'
import type { FeedbackContext, FeedbackReport, FeedbackStore } from '../store/feedback.ts'
import type { MemoryLine } from '../store/memory.ts'
import type { MethodAccess } from '../tools/methods.ts'
import type { ManualAccess, MemoryAccess, QuestProgressCache, ReminderAccess, SurroundingsCache, ToolContext } from '../tools/index.ts'
import type { FirstPersonRenderer } from '../vision/renderer.ts'
import { defined } from '../util.ts'
import type { PendingReminder } from './context.ts'
import type { RunLogStore } from './run-log.ts'

export interface BrainParts {
  bridge: BridgeApi
  memory: MemoryAccess & { lines(): MemoryLine[] }
  /** Manuals: the prompt lists the table of contents, and the model reads them with read_manual. */
  manuals: ManualAccess
  reminders: ReminderAccess & { list(): PendingReminder[] }
  log: ActivityLog
  /** Tokens used so far today (input + output), both lines and the helpers together. */
  todayTokens(): number
  /** Keeps a copy of images from tool results for the panel's conversation log; nothing is saved when absent. */
  pictures?: { save(bytes: Buffer, blocks?: unknown, mediaType?: 'image/png' | 'image/jpeg'): string }
  /** Local packdata (quest book, item table). Without it the tools that need it ask the server instead. */
  packdata?: PackData
  /** For making its own designs: the program sandbox, blueprint drafts, and images the owner uploaded. */
  design?: DesignWorkspace
  planner?: PlannerWorkspace
  firstPerson?: Pick<FirstPersonRenderer, 'render'>
  /**
   * Where the full record of every program run (routines, run_program) is written; nothing is written to disk when
   * absent.
   */
  runLogs?: RunLogStore
  /** Feedback book: feedback the model records with report_problem is kept here. */
  feedback?: FeedbackStore
  /** Base methods (store/methods.ts). Without it those two tools don't work and the prompt has no such section. */
  methods?: MethodAccess
  /** Versions of the brain and the body (mod), attached to every feedback book entry. */
  versions?(): { brain: string; mod?: string }
  /** Recent chat (with position and pointing); nothing is kept when absent, and recent_chat doesn't work. */
  chatLog?: ChatLog
  now?(): number
}

/**
 * Short-lived caches of quest book progress (who finished what) and of the machines nearby: several lookups in a row
 * ask the body only once. One set for both lines and the helpers (same body, same quest book).
 */
export interface Caches {
  questProgress: QuestProgressCache
  surroundings: SurroundingsCache
}

/** Who calls the tools: what differs between a line and a helper. */
export interface ToolCaller {
  botName: string
  canSee: boolean
  /** What a single tool result is cut to: the owner's limit, held to what the caller's model has room for (window.ts). */
  maxResultChars(): number
  /** What it was doing, for a feedback book entry. */
  trace(): Pick<FeedbackContext, 'turn' | 'instruction' | 'recentTools' | 'tasks'>
  /**
   * It added an entry to the feedback book: mention it in the conversation log. The same problem coming up again
   * isn't mentioned, so that it doesn't flood the log.
   */
  reported(report: FeedbackReport): void
}

/** The part of a tool's context that is the same for whoever calls it. */
export function toolParts(parts: BrainParts & { caches: Caches }, caller: ToolCaller): Omit<ToolContext, 'hooks'> {
  const { bridge, memory, manuals, reminders, log, packdata, design, planner, firstPerson, methods, chatLog, feedback, caches } = parts
  return {
    botName: caller.botName,
    ...caches,
    activityLog: log,
    canSeeImages: () => caller.canSee,
    maxResultChars: () => caller.maxResultChars(),
    now: () => parts.now?.() ?? Date.now(),
    ...defined({ bridge, memory, manuals, reminders, packdata, design, planner, firstPerson, methods, chatLog }),
    ...(feedback && {
      feedback: {
        submit: (input) => {
          const { brain, mod } = parts.versions?.() ?? { brain: 'unknown' }
          // It contains no secrets such as keys, and the feedback book redacts once more before saving
          const res = feedback.submit(input, { bot: caller.botName, brainVersion: brain, ...defined({ modVersion: mod }), ...caller.trace() })
          if ('full' in res) return res
          if (!res.merged) caller.reported(res.report)
          return { id: res.report.id, merged: res.merged, count: res.report.count }
        },
      },
    }),
  }
}
