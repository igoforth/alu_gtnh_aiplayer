// The Knowledge page still reads as before in Chinese: base methods and the guide (ported from the brain's i18n-panel2 test).

import assert from 'node:assert/strict'
import { render, waitFor } from '@testing-library/react'
import { beforeAll, describe, it } from 'vitest'
import { GuidePane } from '@/views/knowledge/guide'
import { MethodsPane } from '@/views/knowledge/methods'
import { useLanguage } from './catalog'
import { guide, guidePage, methods, mockApi } from './knowledge-fixtures'

const api = mockApi()
beforeAll(() => useLanguage('zho'))

describe('the Knowledge page in Chinese reads as before', () => {
  it('base methods', async () => {
    api.answers['/methods'] = methods
    const { container } = render(<MethodsPane visit={0} />)
    await waitFor(() => assert.match(container.textContent ?? '', /用料一样时用/))
    assert.match(container.textContent ?? '', /用料一样时用 有序合成，不用 组装机只在有序合成不用工具时/)
    assert.match(container.textContent ?? '', /板 plate，只管 Steel ← 卷板机，从锭 ingot 来/)
  })

  it('the guide opens the Chinese version and offers the English original', async () => {
    Object.assign(api.answers, guide, { '/guide/page?path=gregtech%3Aintro': guidePage(false) })
    const { container } = render(<GuidePane visit={0} arg="gregtech:intro" />)
    await waitFor(() => assert.match(container.textContent ?? '', /欢迎。/))
    assert.ok(api.requests.some((r) => r.url === '/api/guide/page?path=gregtech%3Aintro'))
    assert.match(container.textContent ?? '', /：1 本书、1 页。/)
    assert.match(container.textContent ?? '', /入门看英文原文/)
  })
})
