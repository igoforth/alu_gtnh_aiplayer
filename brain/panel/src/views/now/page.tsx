'use client'

// The "Now" page: at a glance, what it is doing this moment, whether it is stuck, and how it looks in the game.
//   Left: the one-sentence state; each line's details (which step the model is on, where the routine is, the body's
//   task and queue); the helpers; the todo list's open items; the last few steps; a box to tell it something.
//   Right: it in the game (game.tsx).

import { useEffect } from 'react'
import { useTranslation } from '@/i18n'
import { watchLiveClosely } from '@/lib/data'
import type { PageProps } from '../types'
import { Feed, Say, TodoCard } from './activity'
import { Game } from './game'
import { Helpers } from './helpers'
import { Work } from './work'

export function NowPage(_props: PageProps) {
  const { _ } = useTranslation()
  // The game view is asked for every two seconds while this page is open
  useEffect(() => {
    watchLiveClosely(true)
    return () => watchLiveClosely(false)
  }, [])
  return (
    <section id="page-now" className="page grid grid-cols-[minmax(0,1fr)_384px] gap-5 items-start mid:grid-cols-[minmax(0,1fr)]" aria-label={_('Now')}>
      <div className="flex flex-col gap-3.5 min-w-0">
        <div className="flex flex-col gap-3">
          <Work />
        </div>
        <div className="now-helpers">
          <Helpers />
        </div>
        <div className="empty:hidden">
          <TodoCard />
        </div>
        <div className="card now-feed">
          <Feed />
        </div>
        <div className="card py-2.5 px-3">
          <Say />
        </div>
      </div>
      <div
        className="now-game flex flex-col gap-3.5 min-w-0 mid:-order-1 mid:grid mid:grid-cols-[repeat(auto-fit,minmax(340px,1fr))] mid:items-start narrow:order-0"
        aria-label={_('In the game')}
      >
        <Game />
      </div>
    </section>
  )
}
