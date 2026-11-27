/** 这些控制性分组（destination）只含元数据，不属于正文，整段跳过 */
const RTF_SKIP_DESTINATIONS = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object',
  'themedata', 'colorschememapping', 'latentstyles', 'datastore',
  'generator', 'listtable', 'listoverridetable', 'rsidtbl',
  'mmathPr', 'wgrffmtfilter', 'xmlnstbl', 'fldinst',
])

/**
 * 把 RTF 源串解析为纯文本。
 *
 * 逐字符扫描，用 depth 跟踪分组层级；遇到 \*\<dest> 或已知的控制性
 * destination 时记录其所在层级，跳过该层级内的所有内容直到分组闭合。
 */
export function parseRtf(rtf: string): string {
  let out = ''
  let depth = 0
  // 当前 skip 分组的起始 brace 层级；-1 表示未处于 skip 状态。
  // 用单一值而非计数栈：一旦进入 skip，就忽略其内部所有重复的 skip 标记
  // （例如 `{\*\generator ...}` 中 `\*` 与已知 destination `\generator` 会
  // 各想标记一次），直到引发 skip 的那个分组闭合才解除——从根上避免“多次
  // 标记、单次解除”导致的 skip 状态泄漏（会吞掉其后全部正文）。
  let skipDepth = -1
  // \ucN 指定每个 \uN 之后需要跳过的回退字符数，默认 1。
  let uc = 1
  let i = 0

  const isSkipping = () => skipDepth >= 0

  // 跳过 \uN 之后的 uc 个回退 token（一个 \'xx、一个转义字符或一个普通字符各算一个）
  const skipUnicodeFallback = () => {
    if (rtf[i] === ' ') i++ // 控制字与回退字符间的分隔空格
    let remaining = uc
    while (remaining > 0 && i < rtf.length) {
      if (rtf[i] === '{' || rtf[i] === '}') break // 不吞分组定界符
      if (rtf[i] === '\\' && rtf[i + 1] === '\'') i += 4 // \'xx
      else if (rtf[i] === '\\' && (rtf[i + 1] === '{' || rtf[i + 1] === '}' || rtf[i + 1] === '\\')) i += 2
      else i += 1
      remaining--
    }
  }

  while (i < rtf.length) {
    const ch = rtf[i]

    if (ch === '{') {
      depth++
      i++
      continue
    }

    if (ch === '}') {
      depth--
      // 退出引发 skip 的分组层级时解除 skip
      if (isSkipping() && depth < skipDepth) skipDepth = -1
      i++
      continue
    }

    if (ch === '\\') {
      const next = rtf[i + 1]

      // 转义字符 \{ \} \\
      if (next === '{' || next === '}' || next === '\\') {
        if (!isSkipping()) out += next
        i += 2
        continue
      }

      // \* 标记当前分组为可忽略的 destination（仅在尚未 skip 时记录层级）
      if (next === '*') {
        if (!isSkipping()) skipDepth = depth
        i += 2
        continue
      }

      // \uN 或 \uN- ：Unicode 字符（后跟 uc 个回退字符）
      const uMatch = /^\\u(-?\d+)/.exec(rtf.slice(i))
      if (uMatch) {
        if (!isSkipping()) {
          let code = parseInt(uMatch[1]!, 10)
          if (code < 0) code += 65536
          out += String.fromCharCode(code)
        }
        i += uMatch[0].length
        skipUnicodeFallback()
        continue
      }

      // \'xx ：单字节十六进制字符
      const hexMatch = /^\\'([0-9a-fA-F]{2})/.exec(rtf.slice(i))
      if (hexMatch) {
        if (!isSkipping()) out += String.fromCharCode(parseInt(hexMatch[1]!, 16))
        i += hexMatch[0].length
        continue
      }

      // 普通控制字：\word 后可跟可选数字参数，再跟可选的一个空格分隔符
      const wordMatch = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i))
      if (wordMatch) {
        const word = wordMatch[1]!
        if (word === 'uc') {
          // 即便处于 skip 状态也要跟踪 uc，确保退出 skip 后回退跳过仍准确
          const n = parseInt(wordMatch[2] ?? '1', 10)
          if (!Number.isNaN(n) && n >= 0) uc = n
        } else if (RTF_SKIP_DESTINATIONS.has(word)) {
          if (!isSkipping()) skipDepth = depth
        } else if (!isSkipping()) {
          if (word === 'par' || word === 'pard' || word === 'line' || word === 'sect' || word === 'page') {
            out += '\n'
          } else if (word === 'tab' || word === 'cell') {
            out += '\t'
          } else if (word === 'row' || word === 'trowd') {
            out += '\n'
          }
        }
        i += wordMatch[0].length
        continue
      }

      // 落单的反斜杠
      i++
      continue
    }

    // 普通字符
    if (!isSkipping()) {
      if (ch === '\n' || ch === '\r') {
        // RTF 源里的裸换行无意义，忽略
      } else {
        out += ch
      }
    }
    i++
  }

  return out
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}
