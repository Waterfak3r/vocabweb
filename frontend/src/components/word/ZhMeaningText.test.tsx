import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MeaningList } from './MeaningList'
import { ZhMeaningText } from './ZhMeaningText'

const bold = (html: string) => [...html.matchAll(/<strong>([^<]*)<\/strong>/g)].map((match) => match[1])
const text = (html: string) => html.replace(/<[^>]+>/g, '')

describe('ZhMeaningText', () => {
  it('bolds only the main senses and keeps the text intact', () => {
    const html = renderToStaticMarkup(createElement(ZhMeaningText, { text: 'n. 书, 书籍, 帐簿\nv. 登记, 预订\n[计] 工作簿' }))
    expect(bold(html)).toEqual(['书, 书籍', '登记, 预订'])
    expect(text(html)).toBe('n. 书, 书籍, 帐簿v. 登记, 预订[计] 工作簿')
    expect(html.match(/class="zh-meaning-line"/g)).toHaveLength(3)
  })

  it('runs the lines together when inline', () => {
    const html = renderToStaticMarkup(createElement(ZhMeaningText, { text: 'n. 书, 书籍\nv. 预订', inline: true }))
    expect(html).toContain('zh-meaning-inline')
    expect(text(html)).toBe('n. 书, 书籍 v. 预订')
  })
})

describe('MeaningList emphasis', () => {
  it('emphasises Chinese glosses and leaves English definitions in regular weight', () => {
    const html = renderToStaticMarkup(createElement(MeaningList, {
      meanings: [
        { pos: '中文', definition: 'n. 住址, 演说, 举止\nvt. 发表(演说或讲话), 对付, 写地址' },
        { pos: 'n', definition: 'written directions for finding some location' },
      ],
    }))
    expect(bold(html)).toEqual(['住址, 演说', '发表(演说或讲话), 对付'])
    expect(html).toContain('written directions for finding some location')
    expect(html.match(/<strong>/g)).toHaveLength(2)
  })
})
