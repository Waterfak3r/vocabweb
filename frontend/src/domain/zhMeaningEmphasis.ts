/**
 * Which parts of a Chinese gloss are its main, everyday senses.
 *
 * The dictionary's Chinese text comes from ECDICT: one line per part of speech (`n. 书, 书籍, 帐簿`),
 * senses in each line ordered from most to least common, plus field lines (`[计] 工作簿`) and the odd
 * inflection note (`run的过去式和过去分词`). That ordering is the only usage signal the data carries
 * per sense, so the rule is: in every part-of-speech line, the first {@link PRIMARY_SENSES_PER_LINE}
 * senses are primary; field lines, inflection notes and lines without Chinese text are not. A gloss
 * that only has field lines (`internet`: `[计] 因特网, …`) treats its first field line as the general
 * one. Learner-written glosses follow the same rule line by line.
 */
export const PRIMARY_SENSES_PER_LINE = 2

export type ZhSegment = { text: string; primary: boolean }
export type ZhMeaningLine = {
  /** Part-of-speech or field label (`n.`, `vt.`, `[计]`), shown as-is and never emphasised. */
  label: string
  /** The rest of the line in order; joined with the label they reproduce the line exactly. */
  segments: ZhSegment[]
}

const HAS_HAN = /[㐀-鿿]/
// `n.`, `vt.`, `adv.`, `n. & v.`, `a./n.`: ECDICT's part-of-speech prefixes.
const POS_LABEL = /^[a-z]{1,6}\.(?:\s*[&/,]\s*[a-z]{1,6}\.)*\s*/i
const FIELD_LABEL = /^(?:\[[^\]\n]{1,12}\]|【[^】\n]{1,12}】)\s*/
const INFLECTION_NOTE = /(?:过去式|过去分词|现在分词|复数|比较级|最高级|第三人称)/
const OPEN = '(（[【《<'
const CLOSE = ')）]】》>'
const SEPARATORS = ',，;；'

/** Split at top-level sense separators, keeping every character: [sense, separator, sense, ...]. */
function splitSenses(body: string): string[] {
  const pieces: string[] = []
  let depth = 0
  let current = ''
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!
    if (OPEN.includes(char)) depth += 1
    else if (CLOSE.includes(char)) depth = Math.max(0, depth - 1)
    if (depth === 0 && SEPARATORS.includes(char)) {
      // The separator plus any spaces after it stay with the separator piece.
      let separator = char
      while (body[index + 1] === ' ') { separator += ' '; index += 1 }
      pieces.push(current, separator)
      current = ''
      continue
    }
    current += char
  }
  pieces.push(current)
  return pieces
}

function parseLine(line: string, fieldAsGeneral = false): ZhMeaningLine {
  const field = line.match(FIELD_LABEL)
  if (field && !fieldAsGeneral) return { label: field[0], segments: [{ text: line.slice(field[0].length), primary: false }] }
  const label = field?.[0] ?? line.match(POS_LABEL)?.[0] ?? ''
  const body = line.slice(label.length)
  // `run的过去式和过去分词` is a note, not a sense; `国家（country的复数）` is a sense with a note attached.
  const unbracketed = body.replace(/[(（][^)）]*[)）]/g, '')
  if (!HAS_HAN.test(body) || (!label && INFLECTION_NOTE.test(unbracketed))) {
    return { label, segments: [{ text: body, primary: false }] }
  }
  const segments: ZhSegment[] = []
  let sense = 0
  const pieces = splitSenses(body)
  pieces.forEach((piece, index) => {
    if (!piece) return
    const isSeparator = index % 2 === 1
    const isSense = !isSeparator && piece.trim() !== ''
    // A separator is bold only between two primary senses, so `书, 书籍` reads as one bold run.
    const nextIsSense = isSeparator && (pieces[index + 1] ?? '').trim() !== ''
    const primary = isSense
      ? sense < PRIMARY_SENSES_PER_LINE
      : isSeparator && nextIsSense && sense >= 1 && sense < PRIMARY_SENSES_PER_LINE
    if (isSense) sense += 1
    const last = segments.at(-1)
    if (last && last.primary === primary) last.text += piece
    else segments.push({ text: piece, primary })
  })
  return { label, segments }
}

/** Non-empty trimmed lines of a gloss. A few ECDICT glosses carry escaped line breaks as literal text (`第一的\r`): treat them as breaks. */
export function glossLines(text: string): string[] {
  return text.replace(/\\r\\n|\\[rn]/g, '\n').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

/** A gloss on one line, senses joined with a separator — for compact spots such as choice options. */
export function singleLineGloss(text: string): string {
  return glossLines(text).join('；')
}

/** Lines of a Chinese gloss with the primary senses marked. Pure and cheap: safe to call per render. */
export function parseZhMeaning(text: string): ZhMeaningLine[] {
  const lines = glossLines(text)
  const parsed = lines.map((line) => parseLine(line))
  if (parsed.some((line) => line.segments.some((segment) => segment.primary))) return parsed
  const firstField = lines.findIndex((line) => FIELD_LABEL.test(line))
  if (firstField >= 0) parsed[firstField] = parseLine(lines[firstField]!, true)
  return parsed
}
