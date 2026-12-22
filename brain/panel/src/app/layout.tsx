import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import './panel.css'

export const metadata: Metadata = {
  title: 'AI player',
  icons: { icon: 'data:,' },
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  colorScheme: 'dark',
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}
