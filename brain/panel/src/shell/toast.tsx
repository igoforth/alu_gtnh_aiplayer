'use client'

import { toastStore } from '@/lib/toast'

export function Toast() {
  const toast = toastStore.use()
  return (
    <div id="toast" className={toast?.bad ? 'toast bad' : 'toast'} role="status" hidden={!toast}>
      {toast?.message ?? ''}
    </div>
  )
}
