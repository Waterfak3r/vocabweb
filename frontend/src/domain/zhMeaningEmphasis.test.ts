import { describe, expect, it } from 'vitest'
import { parseZhMeaning, singleLineGloss, type ZhMeaningLine } from './zhMeaningEmphasis'

/** `n. **书, 书籍**, 帐簿`: the line as text with the primary runs wrapped in ** **. */
function marked(line: ZhMeaningLine) {
  return line.label + line.segments.map((segment) => segment.primary ? `**${segment.text}**` : segment.text).join('')
}
const render = (text: string) => parseZhMeaning(text).map(marked)

describe('parseZhMeaning', () => {
  it('bolds the first two senses of each part-of-speech line, never field lines', () => {
    expect(render('n. 书, 书籍, 帐簿, 名册, 工作簿\nv. 登记, 预订\n[计] 工作簿')).toEqual([
      'n. **书, 书籍**, 帐簿, 名册, 工作簿',
      'v. **登记, 预订**',
      '[计] 工作簿',
    ])
  })

  it('leaves inflection notes and lines without Chinese in regular weight', () => {
    expect(render('vi. 跑, 奔跑, 跑步\nrun的过去式和过去分词\nsee also: sprint')).toEqual([
      'vi. **跑, 奔跑**, 跑步',
      'run的过去式和过去分词',
      'see also: sprint',
    ])
    expect(render('国家（country的复数）')).toEqual(['**国家（country的复数）**'])
    expect(render('(fund-raise 的现在分词) 募金')).toEqual(['**(fund-raise 的现在分词) 募金**'])
  })

  it('does not split a sense at a comma inside brackets', () => {
    expect(render('v. 覆盖；用头巾包；使(马,鹰等)戴头罩')).toEqual(['v. **覆盖；用头巾包**；使(马,鹰等)戴头罩'])
    expect(render('vt. 发表(演说或讲话), 对付, 写地址')).toEqual(['vt. **发表(演说或讲话), 对付**, 写地址'])
  })

  it('applies the same rule to a learner-written gloss without a part of speech', () => {
    expect(render('书；预订；登记')).toEqual(['**书；预订**；登记'])
    expect(render('苹果')).toEqual(['**苹果**'])
  })

  it('reproduces every line exactly', () => {
    const text = 'n. 住址, 演说, 举止\r\nvt.  发表(演说或讲话) ,对付,\n  [医] 地址  '
    const lines = parseZhMeaning(text)
    expect(lines.map((line) => line.label + line.segments.map((segment) => segment.text).join(''))).toEqual([
      'n. 住址, 演说, 举止',
      'vt.  发表(演说或讲话) ,对付,',
      '[医] 地址',
    ])
    expect(marked(lines[1]!)).toBe('vt.  **发表(演说或讲话) ,对付**,')
  })

  it('treats the first field line as general when a gloss has nothing else', () => {
    expect(render('[计] 因特网, 国际互连网, 网际网络')).toEqual(['[计] **因特网, 国际互连网**, 网际网络'])
    expect(render('[计] 处理\n[化] 加工')).toEqual(['[计] **处理**', '[化] 加工'])
    expect(render('run的过去式和过去分词\n[计] 运行')).toEqual(['run的过去式和过去分词', '[计] **运行**'])
  })

  it('handles empty text', () => {
    expect(parseZhMeaning('')).toEqual([])
    expect(parseZhMeaning(' \n ')).toEqual([])
  })

  it('treats literal escaped line breaks from ECDICT as real ones', () => {
    expect(render('第一个字母 A; 一个; 第一的\r\nart. [计] 累加器, 加法器')).toEqual([
      '**第一个字母 A; 一个**; 第一的',
      'art. **[计] 累加器, 加法器**',
    ])
    expect(render('n. 书\nv. 预订')).toEqual(['n. **书**', 'v. **预订**'])
  })
})

describe('singleLineGloss', () => {
  it('joins real and escaped line breaks into one line', () => {
    expect(singleLineGloss('n. 第一\r\nadj. 首要的\n')).toBe('n. 第一；adj. 首要的')
  })
})
