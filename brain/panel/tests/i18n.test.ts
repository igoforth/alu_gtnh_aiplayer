import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { _, currentLanguage, locale } from '@/i18n'
import { duration } from '@/lib/format'
import { bearing, dimName, facing, taskName } from '@/lib/game'
import { useLanguage } from './catalog'

describe('the panel in Chinese', () => {
  it('reads its words from the zho catalog', async () => {
    await useLanguage('zho')
    assert.equal(currentLanguage(), 'zho')
    assert.equal(locale(), 'zh-CN')
    assert.equal(_('Thinking'), '在想')
    assert.equal(duration(125_000), '2 分 05 秒')
    assert.equal(dimName(-1), '下界')
    assert.equal(taskName('deposit'), '存东西')
    assert.equal(facing(0), '南')
    assert.equal(bearing(1, -1), '东北')
    assert.equal(document.documentElement.lang, 'zh-CN')
  })
})
