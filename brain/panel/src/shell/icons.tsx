// The page icons of the bottom bar on a phone: 20×20 line drawings in the text's color.

import type { ReactNode } from 'react'
import type { BOT_PAGES } from './route'

const PATHS: Record<(typeof BOT_PAGES)[number], ReactNode> = {
  now: <path d="M2.5 10.5h3.2l2.1-5.5 4 10 2.2-4.5h3.5" />,
  chat: <path d="M3.5 4h13v9.5H9L5.5 17v-3.5h-2z" />,
  todo: <path d="M3 5.5l1.5 1.5L7 4M3 13l1.5 1.5L7 11.5M10 5.5h7M10 13h7" />,
  knowledge: <path d="M10 5.5C8 4 5.5 3.8 3 4v11c2.5-.2 5 0 7 1.5 2-1.5 4.5-1.7 7-1.5V4c-2.5-.2-5 0-7 1.5zM10 5.5v11" />,
  build: <path d="M10 2.8l6.5 3.6v7.2L10 17.2l-6.5-3.6V6.4zM3.5 6.4L10 10l6.5-3.6M10 10v7.2" />,
  settings: <path d="M3 6h8M15 6h2M3 14h2M9 14h8M13 4v4M7 12v4" />,
}

export function PageIcon({ page }: { page: (typeof BOT_PAGES)[number] }) {
  return (
    <svg
      className="nav-icon"
      viewBox="0 0 20 20"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[page]}
    </svg>
  )
}
