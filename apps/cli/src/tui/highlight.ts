/**
 * 零依赖轻量级终端语法高亮器。
 *
 * 覆盖 Markdown 代码块与工具输出（diff / json / ts / py / go / rust / sh / yaml / sql / css 等）。
 * 只做单行词法着色，不引入第三方解析器，保持 CLI 打包体积轻量且流式渲染流畅。
 */
import { colorCode, fgStyle, paint } from './palette'

const cKw = fgStyle('synKeyword')
const cStr = fgStyle('synString')
const cCom = fgStyle('synComment')
const cNum = fgStyle('synNumber')
const cType = fgStyle('synType')
const cFunc = fgStyle('synFunc')
const cProp = fgStyle('synProp')
const cFg = fgStyle('fg')
const cMuted = fgStyle('muted')
const cInfo = fgStyle('info')

const JS_KW = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'package',
  'private', 'protected', 'public', 'readonly', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield', 'as', 'satisfies',
])
const PY_KW = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue',
  'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in',
  'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
])
const GO_KW = new Set([
  'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for',
  'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select',
  'struct', 'switch', 'type', 'var', 'true', 'false', 'nil',
])
const RS_KW = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern',
  'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub',
  'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe',
  'use', 'where', 'while', 'Some', 'None', 'Ok', 'Err',
])
const SH_KW = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac',
  'function', 'return', 'exit', 'export', 'local', 'readonly', 'source', 'true', 'false', 'cd',
  'echo', 'printf', 'grep', 'sed', 'awk', 'cat', 'ls', 'find', 'git', 'bun', 'npm', 'pnpm', 'node',
])
const SQL_KW = new Set([
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE',
  'DROP', 'ALTER', 'INDEX', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AND', 'OR', 'NOT', 'NULL',
  'AS', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION', 'ALL', 'DESC', 'ASC',
  'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'DEFAULT', 'TRUE', 'FALSE', 'BEGIN', 'COMMIT', 'ROLLBACK',
])

const KEYWORDS_BY_LANG = (lang: string): { kw: Set<string>; hashComment: boolean; sqlComment: boolean; caseInsensitive?: boolean } => {
  const l = lang.toLowerCase()
  if (['py', 'python', 'rb', 'ruby'].includes(l)) return { kw: PY_KW, hashComment: true, sqlComment: false }
  if (['sh', 'bash', 'zsh', 'shell', 'fish'].includes(l)) return { kw: SH_KW, hashComment: true, sqlComment: false }
  if (['go', 'golang'].includes(l)) return { kw: GO_KW, hashComment: false, sqlComment: false }
  if (['rs', 'rust'].includes(l)) return { kw: RS_KW, hashComment: false, sqlComment: false }
  if (['sql', 'sqlite', 'postgres', 'mysql'].includes(l)) return { kw: SQL_KW, hashComment: false, sqlComment: true, caseInsensitive: true }
  return { kw: JS_KW, hashComment: false, sqlComment: false }
}

/** 对 diff 单行着色（支持 Markdown diff 块与工具输出）。 */
export function highlightDiffLine(line: string): string {
  if (line.startsWith('@@')) return cInfo(line)
  if (line.startsWith('+++') || line.startsWith('---')) return paint(line, { fg: 'muted', bold: true })
  if (line.startsWith('+')) return paint(line, { fg: 'synAddFg', bg: 'synAddBg' })
  if (line.startsWith('-')) return paint(line, { fg: 'synDelFg', bg: 'synDelBg' })
  return cMuted(line)
}

function highlightJsonLine(line: string): string {
  return line.replace(
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    (match, str: string | undefined, colon: string | undefined, lit: string | undefined) => {
      if (str !== undefined) return colon ? cProp(str) + cMuted(colon) : cStr(str)
      if (lit !== undefined) return cKw(lit)
      return cNum(match)
    },
  )
}

function highlightYamlLine(line: string): string {
  const commentIdx = line.search(/(^|\s)#/)
  if (commentIdx >= 0) {
    const split = line[commentIdx] === '#' ? commentIdx : commentIdx + 1
    return highlightYamlLine(line.slice(0, split)) + cCom(line.slice(split))
  }
  const kv = /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(:)(\s*)(.*)$/.exec(line)
  if (!kv) return cFg(line)
  const [, indent, key, colon, space, rest] = kv
  const value = !rest ? ''
    : /^["'].*["']$/.test(rest) ? cStr(rest)
    : /^(?:true|false|null|~)$/i.test(rest) ? cKw(rest)
    : /^-?\d+(?:\.\d+)?$/.test(rest) ? cNum(rest)
    : cStr(rest)
  return cMuted(indent!) + cProp(key!) + cMuted(colon!) + space! + value
}

function highlightCodeLine(line: string, lang: string): string {
  const l = lang.toLowerCase()
  if (l === 'diff' || l === 'patch') return highlightDiffLine(line)
  if (l === 'json' || l === 'jsonc') return highlightJsonLine(line)
  if (l === 'yaml' || l === 'yml' || l === 'toml') return highlightYamlLine(line)
  if (l === 'md' || l === 'markdown') {
    if (/^#{1,6}\s/.test(line)) return paint(line, { fg: 'accent', bold: true })
    if (/^\s*[-*+]\s/.test(line)) return cFg(line).replace(/^(\s*[-*+])/, m => fgStyle('accent')(m))
    return cFg(line)
  }

  const { kw, hashComment, sqlComment, caseInsensitive } = KEYWORDS_BY_LANG(l)
  const commentPrefix = sqlComment ? '--' : hashComment ? '#' : '//'
  const tokenRe = sqlComment
    ? /(--.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b/g
    : hashComment
      ? /((?:^|\s)#.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`)|(--?[A-Za-z][A-Za-z0-9_-]*)\b|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b/g
      : /(\/\/.*$|\/\*.*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?n?)\b|\b([A-Za-z_$][A-Za-z0-9_$]*)(?=\s*\()|\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g

  // 快速处理纯注释行
  if (line.trimStart().startsWith(commentPrefix) || line.trimStart().startsWith('/*') || line.trimStart().startsWith('* ')) {
    return `\x1b[3;${colorCode('synComment')}m${line}\x1b[23;39m`
  }

  if (sqlComment) {
    return line.replace(tokenRe, (match, com, str, num, ident) => {
      if (com) return `\x1b[3;${colorCode('synComment')}m${com}\x1b[23;39m`
      if (str) return cStr(str)
      if (num) return cNum(num)
      if (ident) {
        const lookup = caseInsensitive ? ident.toUpperCase() : ident
        if (kw.has(lookup)) return cKw(ident)
        if (/^[A-Z]/.test(ident)) return cType(ident)
      }
      return match
    })
  }

  if (hashComment) {
    return line.replace(tokenRe, (match, com, str, flag, num, ident) => {
      if (com) return `\x1b[3;${colorCode('synComment')}m${com}\x1b[23;39m`
      if (str) return cStr(str)
      if (flag) return cProp(flag)
      if (num) return cNum(num)
      if (ident) {
        if (kw.has(ident)) return cKw(ident)
        if (/^[A-Z][A-Za-z0-9_]+$/.test(ident)) return cType(ident)
      }
      return match
    })
  }

  return line.replace(tokenRe, (match, com, str, num, fn, ident) => {
    if (com) return `\x1b[3;${colorCode('synComment')}m${com}\x1b[23;39m`
    if (str) return cStr(str)
    if (num) return cNum(num)
    if (fn) return kw.has(fn) ? cKw(fn) : cFunc(fn)
    if (ident) {
      if (kw.has(ident)) return cKw(ident)
      if (/^[A-Z][A-Za-z0-9_]*$/.test(ident)) return cType(ident)
    }
    return match
  })
}

/** 供 MarkdownTheme.highlightCode 使用的入口。 */
export function highlightCode(code: string, lang?: string): string[] {
  const normalized = (lang ?? '').trim()
  const lines = code.replace(/\r\n?/g, '\n').split('\n')
  if (!normalized || normalized === 'text' || normalized === 'plain' || normalized === 'txt') {
    return lines.map(line => cFg(line))
  }
  return lines.map(line => highlightCodeLine(line, normalized))
}

/** 判断一段工具输出是否像 unified diff，便于展开时自动着色。 */
export function looksLikeDiff(lines: readonly string[]): boolean {
  let hasHunk = false
  let changes = 0
  for (const line of lines.slice(0, 60)) {
    if (line.startsWith('@@ ') || line.startsWith('diff --git ') || line.startsWith('--- ')) hasHunk = true
    if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) changes++
  }
  return hasHunk && changes > 0
}
