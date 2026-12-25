'use client'

// What the "Now" page's cards are made of: the card with its head, a row under a name, and a tool call in one line.

import type { ReactNode } from 'react'
import { useTranslation } from '@/i18n'
import { describeArgs } from '@/lib/logmodel'
import { itemName } from '@/lib/names'

interface NowCardProps {
  /** The tag at the start of the head, and its tone. */
  tag: string
  tone: string
  title: ReactNode
  /** What follows the title in the head. */
  head?: ReactNode
  className?: string
  role?: string
  children: ReactNode
}

export function NowCard({ tag, tone, title, head, className = '', role, children }: NowCardProps) {
  return (
    <div className={`card now-card py-3 px-4 ${className}`} role={role}>
      <div className="now-card-head flex flex-wrap items-baseline gap-x-2.5 gap-y-1 mb-2">
        <span className={`tag ${tone}`}>{tag}</span>
        <strong className="text-[15px]">{title}</strong>
        {head}
      </div>
      {children}
    </div>
  )
}

export function NowRow({ label, className = '', children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div className="now-row grid grid-cols-[4.5em_minmax(0,1fr)] gap-2.5 py-0.75 items-baseline">
      <span className="text-muted text-sm whitespace-nowrap">{label}</span>
      <div className={`min-w-0 wrap-anywhere ${className}`}>{children}</div>
    </div>
  )
}

/** A tool's name and its arguments in words. */
export function ToolWords({ name, args, short = args }: { name: string; args: string | undefined; short?: string | undefined }) {
  return (
    <>
      <span className="feed-tool">{name}</span>
      <span className="truncate flex-[0_1_auto] min-w-0">{describeArgs(args, itemName) ?? short ?? ''}</span>
    </>
  )
}

interface ToolLineProps {
  name: string
  /** The arguments in full, and what to show when they do not parse. */
  args: string | undefined
  short?: string | undefined
  /** Undefined: not back yet. */
  result: string | undefined
  isError?: boolean | undefined
  pending?: boolean
  as?: 'div' | 'summary'
}

/** A tool call in one line: the name, the arguments in words, the result. */
export function ToolLine({ name, args, short, result, isError, pending = false, as: Tag = 'div' }: ToolLineProps) {
  const { _ } = useTranslation()
  return (
    <Tag className={`now-tool flex gap-2 items-baseline min-w-0 ${Tag === 'summary' ? 'list-none [&::-webkit-details-marker]:hidden' : ''}`}>
      <ToolWords name={name} args={args} short={short} />
      <span className={`truncate flex-[1_1_30%] min-w-0 text-md ${pending ? 'text-warn' : isError ? 'text-bad' : 'text-muted'}`}>
        {result === undefined ? _('(not back yet)') : `→ ${result}`}
      </span>
    </Tag>
  )
}
