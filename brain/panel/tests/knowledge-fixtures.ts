// The brain's answers the Knowledge page's tests give.

export const methods = {
  available: true,
  entries: [
    { key: 'same:a', kind: 'same', use: '有序合成', over: '组装机', noTools: true, by: 'owner', at: Date.now(), why: '' },
    { key: 'part:plate:Steel', kind: 'part', prefix: 'plate', material: 'Steel', way: '卷板机', from: 'ingot', by: 'self', at: Date.now() },
  ],
}

export const guide = {
  '/guide': { available: true, pages: 1, books: [{ book: 'gregtech', title: 'GregTech', pages: 1, englishOnly: 0 }] },
  '/guide?book=gregtech': {
    available: true,
    pages: 1,
    books: [],
    book: 'gregtech',
    list: [{ path: 'gregtech:intro', book: 'gregtech', title: '入门', lang: 'zh_cn', english: true }],
  },
}

export const guidePage = (english: boolean) => ({
  path: 'gregtech:intro',
  book: 'gregtech',
  title: english ? 'Introduction' : '入门',
  lang: english ? 'en_us' : 'zh_cn',
  english: true,
  items: [],
  children: [],
  sections: [],
  text: english ? 'Welcome.' : '欢迎。',
})
