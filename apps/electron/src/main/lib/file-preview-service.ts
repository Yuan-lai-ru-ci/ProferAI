/**
 * 文件预览服务 — 内联预览支持
 *
 * 提供文件路径解析、PDF 预览 HTML 生成、DOCX 转 HTML 等功能，
 * 供 PreviewPanel 内联面板使用。
 */

import { basename, join, dirname, extname, resolve, posix as pathPosix } from 'node:path'
import { readFileSync, readdirSync, statSync, mkdirSync, existsSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { createHash } from 'node:crypto'
import AdmZip from 'adm-zip'
import { DOMParser } from '@xmldom/xmldom'
import type { OfficePreviewResult } from '@profer/shared'
import { getConfigDir } from './config-paths'
import { getWorkspacesIndexPath, resolveWorkspaceLocation } from './workspace-locator'
import { readJsonFileSafe } from './safe-file'
const PDFJS_PACKAGE = 'pdfjs-dist'

/** 文件大小限制：50MB */
const MAX_FILE_SIZE = 50 * 1024 * 1024
const MAX_XLSX_SHEETS = 8
const MAX_XLSX_ROWS = 100
const MAX_XLSX_COLUMNS = 40
const MAX_PPTX_SLIDES = 80

// ─── 临时文件 ───

function getPreviewTmpDir(): string {
  const dir = join(tmpdir(), 'profer-preview')
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return dir
}

function writeTempHtml(html: string): string {
  const tmpDir = getPreviewTmpDir()
  const contentHash = createHash('md5').update(html).digest('hex').slice(0, 16)
  const tmpFile = join(tmpDir, `preview-${contentHash}.html`)
  if (!existsSync(tmpFile)) {
    writeFileSync(tmpFile, html, 'utf-8')
  }
  return tmpFile
}

/** 清理所有临时预览文件 */
export function cleanPreviewTmpDir(): number {
  const dir = join(tmpdir(), 'profer-preview')
  if (!existsSync(dir)) return 0
  let count = 0
  try {
    for (const f of readdirSync(dir)) {
      try { unlinkSync(join(dir, f)); count++ } catch { /* skip */ }
    }
  } catch { /* skip */ }
  return count
}

// ─── 路径解析 ───

/** 展开当前用户的 shell 风格 home 缩写；不猜测 ~other-user。 */
export function expandHomeDirectory(filePath: string): string {
  if (filePath === '~') return homedir()
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return resolve(homedir(), ...filePath.slice(2).split(/[\\/]+/))
  }
  return filePath
}

/**
 * 在目录中递归搜索指定文件名
 */
/** 构建产物/历史归档目录名：全局 fallback 搜索不进入这些目录。 */
const NON_SEARCHABLE_SEGMENTS = new Set(['artifacts', 'releases', 'out', 'out-commercial', 'coverage', 'Pods', 'DerivedData', 'vendor', '.turbo'])

/** 路径本身或其任一祖先属于构建产物/包内容时，不再作为搜索根或递归目标。 */
function isNonSearchablePath(filePath: string): boolean {
  if (filePath.includes('.app/')) return true
  return filePath.split(/[\\/]/).some(segment => NON_SEARCHABLE_SEGMENTS.has(segment))
}

function searchFileInDir(dir: string, targetName: string, maxDepth = 8): string | null {
  const SKIP_DIRS = new Set([
    'node_modules', '.git', 'dist', '.next', '__pycache__', '.venv', 'build', '.cache', 'target',
    // 构建产物/历史归档：项目根下动辄几万文件，全局 fallback 扫它们只会把主进程打满。
    'artifacts', 'releases', 'out', 'out-commercial', 'coverage', 'Pods', 'DerivedData', 'vendor', '.turbo',
  ])
  let scanned = 0
  const MAX_SCANNED = 200

  function walk(current: string, depth: number): string | null {
    if (depth > maxDepth || scanned > MAX_SCANNED) return null
    if (depth > 0 && isNonSearchablePath(current)) return null
    try {
      const entries = readdirSync(current, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isFile() && entry.name === targetName) {
          return join(current, entry.name)
        }
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        // .app 包内部是 Electron 资源（Frameworks/Resources），不是用户文件。
        if (entry.name.endsWith('.app')) continue
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        scanned++
        const found = walk(join(current, entry.name), depth + 1)
        if (found) return found
      }
    } catch { /* permission denied etc */ }
    return null
  }

  return walk(dir, 0)
}

/** 相对路径 fallback 搜索的常用用户目录 */
function searchCommonDirs(filePath: string): string | null {
  const home = homedir()
  const commonDirs = [
    join(home, 'Desktop'),
    join(home, 'Documents'),
    join(home, 'Downloads'),
  ]
  for (const dir of commonDirs) {
    const candidate = resolve(dir, filePath)
    if (existsSync(candidate)) return candidate
  }
  return null
}

// ─── 全局目录收集（相对路径 fallback 用）───

/** 相对路径全局 fallback 的结果缓存：消息重渲染会对同一路径反复解析，不能每次都扫目录。 */
const globalResolveCache = new Map<string, { result: string | null; ts: number }>()
const GLOBAL_RESOLVE_CACHE_TTL = 30_000
const GLOBAL_RESOLVE_CACHE_MAX = 500

/** 全局搜索目录缓存 */
let _globalSearchDirsCache: { dirs: string[]; ts: number } | null = null
/** 缓存 TTL：30 秒，平衡实时性与性能 */
const GLOBAL_SEARCH_CACHE_TTL = 30_000

/** 丢弃全局搜索目录缓存（测试重置 / 工作区集合发生变更后主动刷新）。 */
export function resetGlobalSearchDirsCache(): void {
  _globalSearchDirsCache = null
}

/**
 * 按存储模式收集工作区级搜索根：
 *
 * - `managed`：工作区目录（`<configDir>/agent-workspaces/<slug>`）+ 其下一层会话目录，
 *   与改造前逐字一致；
 * - `project`：只加**项目根**（`rootPath`）。中央 `~/.profer/agent-workspaces/<slug>` 是
 *   Profer 的运行时目录，不是用户项目，把它当搜索根会在项目文件缺失时回退到配置目录；
 *   会话运行目录（附件等）只按具体 `sessions/<id>` 加入。
 *
 * 工作区集合以索引为唯一来源；索引缺失（旧版 / 首次启动）时退回目录枚举，保持旧行为。
 */
function collectWorkspaceSearchDirs(configDir: string): string[] {
  const dirs: string[] = []
  const workspacesDir = join(configDir, 'agent-workspaces')
  const slugs = new Set<string>()

  const index = readJsonFileSafe<{ workspaces?: Array<{ slug?: string }> }>(getWorkspacesIndexPath())
  for (const entry of index?.workspaces ?? []) {
    if (entry && typeof entry.slug === 'string' && entry.slug.length > 0) slugs.add(entry.slug)
  }
  if (slugs.size === 0 && existsSync(workspacesDir)) {
    try {
      for (const name of readdirSync(workspacesDir)) {
        if (!name.startsWith('.')) slugs.add(name)
      }
    } catch { /* skip */ }
  }

  const pushChildDirs = (root: string): void => {
    try {
      for (const child of readdirSync(root)) {
        if (child.startsWith('.')) continue
        const childPath = join(root, child)
        if (isNonSearchablePath(childPath)) continue
        try {
          if (statSync(childPath).isDirectory()) dirs.push(childPath)
        } catch { /* skip */ }
      }
    } catch { /* skip */ }
  }

  for (const slug of slugs) {
    const location = resolveWorkspaceLocation(slug)
    if (location.mode === 'project') {
      if (existsSync(location.rootPath) && !isNonSearchablePath(location.rootPath)) dirs.push(location.rootPath)
      // 会话运行时目录：新布局在项目内 `.profer/sessions`，旧布局在中央 runtimeDir。
      // 两处都扫，保证迁移期的旧会话文件仍能被预览/相对路径解析找到。
      for (const sessionsDir of [join(location.configDir, 'sessions'), join(location.runtimeDir, 'sessions')]) {
        if (existsSync(sessionsDir)) pushChildDirs(sessionsDir)
      }
      continue
    }
    if (!existsSync(location.configDir)) continue
    if (!isNonSearchablePath(location.configDir)) dirs.push(location.configDir)
    pushChildDirs(location.configDir)
  }

  return dirs
}

/**
 * 收集所有潜在的搜索目录：
 * - 工作区搜索根（managed = 工作区配置目录；project = 项目根 rootPath；不含中央工作区壳）
 * - agent-sessions.json 中所有会话的 attachedDirectories
 *
 * 用于相对路径在 basePaths 中找不到时的全局 fallback 搜索。
 * 结果会缓存 30 秒以避免每次文件路径解析都读取磁盘。
 */
function collectGlobalSearchDirs(): string[] {
  const now = Date.now()
  if (_globalSearchDirsCache && (now - _globalSearchDirsCache.ts) < GLOBAL_SEARCH_CACHE_TTL) {
    return _globalSearchDirsCache.dirs
  }

  const dirs = new Set<string>()

  try {
    const configDir = getConfigDir()

    // 1. 收集工作区搜索根（project 用 rootPath，managed 用工作区配置目录）
    for (const dir of collectWorkspaceSearchDirs(configDir)) dirs.add(dir)

    // 2. 收集 agent-sessions.json 中的 attachedDirectories 和 forkSourceDir
    const indexPath = join(configDir, 'agent-sessions.json')
    if (existsSync(indexPath)) {
      try {
        const raw = readFileSync(indexPath, 'utf-8')
        const index = JSON.parse(raw) as {
          sessions?: Array<{
            attachedDirectories?: string[]
            forkSourceDir?: string
          }>
        }
        for (const session of index.sessions ?? []) {
          if (session.attachedDirectories) {
            for (const d of session.attachedDirectories) {
              if (d && existsSync(d)) dirs.add(d)
            }
          }
          if (session.forkSourceDir && existsSync(session.forkSourceDir)) {
            dirs.add(session.forkSourceDir)
          }
        }
      } catch { /* JSON 解析失败不影响功能 */ }
    }
  } catch { /* 全局搜索目录收集失败时降级为空列表 */ }

  const result = Array.from(dirs).filter(dir => !isNonSearchablePath(dir))
  _globalSearchDirsCache = { dirs: result, ts: now }
  return result
}

/**
 * 解析待预览的文件路径
 * - 绝对路径：直接 resolve，不存在时 fallback 搜索
 * - 相对路径：依次尝试 basePaths，返回第一个存在的；都不存在则 fallback 搜索
 *
 * opts.skipGlobalSearch=true 时跳过一切同步递归目录搜索（collectGlobalSearchDirs / searchFileInDir），
 * 只做 basePaths 直接拼接、home、常用用户目录的 existsSync 快速判断。
 * 供 FilePathChip 批量预检使用，避免批量 IPC 触发多次同步全局目录遍历阻塞主进程。
 */
export function resolveTargetPath(filePath: string, basePaths?: string[], opts?: { skipGlobalSearch?: boolean }): string {
  const expandedPath = expandHomeDirectory(filePath)
  if (expandedPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(expandedPath)) {
    const direct = resolve(expandedPath)
    if (existsSync(direct)) return direct
    const name = basename(direct)
    if (!opts?.skipGlobalSearch) {
      if (basePaths) {
        for (const base of basePaths) {
          if (!base) continue
          const found = searchFileInDir(base, name)
          if (found) return found
        }
      }
      const awIdx = expandedPath.indexOf('agent-workspaces')
      if (awIdx !== -1) {
        const wsRoot = expandedPath.slice(0, awIdx + 'agent-workspaces'.length)
        if (existsSync(wsRoot)) {
          const found = searchFileInDir(wsRoot, name)
          if (found) return found
        }
      }
    }
    return direct
  }
  if (basePaths && basePaths.length > 0) {
    const firstSegment = filePath.split('/')[0]
    if (firstSegment) {
      for (const base of basePaths) {
        if (!base) continue
        if (basename(base) === firstSegment) {
          const candidate = resolve(dirname(base), filePath)
          if (existsSync(candidate)) return candidate
        }
      }
    }
    for (const base of basePaths) {
      if (!base) continue
      const candidate = resolve(base, filePath)
      if (existsSync(candidate)) return candidate
    }
    const home = homedir()
    const homeCandidate = resolve(home, filePath)
    if (existsSync(homeCandidate)) return homeCandidate
    // 相对路径在 basePaths 和 home 都找不到时，搜常用用户目录（Desktop/Documents/Downloads）
    const commonFound = searchCommonDirs(filePath)
    if (commonFound) return commonFound
    // 全局 fallback：在所有已知工作区和附加目录中搜索（按文件名，递归 2 层）
    const gName = basename(filePath)
    if (opts?.skipGlobalSearch) {
      // 预检快速查找：在 basePaths 内做浅层递归（深度 3），把工作区/授权目录内
      // 子目录中的文件识别为「已存在」，避免裸文件名引用几乎全部落到「待查找」；
      // 不做跨工作区全局搜索（那部分延迟到点击时完整解析），避免批量预检阻塞主进程
      for (const base of basePaths) {
        if (!base) continue
        const found = searchFileInDir(base, gName, 3)
        if (found) return found
      }
    } else {
      // 全局 fallback 会扫多个工作区目录；同一路径在消息重渲染时会被反复解析，
      // 用 30s 结果缓存（含未找到）把重复搜索压成一次。
      const cacheKey = `rel\0${filePath}\0${basePaths.join('\0')}`
      const cached = globalResolveCache.get(cacheKey)
      if (cached && Date.now() - cached.ts < GLOBAL_RESOLVE_CACHE_TTL) {
        return cached.result ?? resolve(basePaths[0]!, filePath)
      }
      const globalDirs = collectGlobalSearchDirs()
      // 先尝试直接拼接（快路径）
      let found: string | null = null
      for (const dir of globalDirs) {
        const candidate = resolve(dir, filePath)
        if (existsSync(candidate)) { found = candidate; break }
      }
      // 再尝试在全局目录中按文件名搜索（默认深度 8，与绝对路径分支/下方 264 行一致；
      // 受 searchFileInDir 内 MAX_SCANNED=200 + 跳过 node_modules/.git/构建产物等硬上限约束，
      // 深度 3 会漏掉 apps/electron/src/main/lib/xxx 这类第 5 层的裸文件名）
      if (!found) {
        for (const dir of globalDirs) {
          const foundInDir = searchFileInDir(dir, gName)
          if (foundInDir) { found = foundInDir; break }
        }
      }
      if (globalResolveCache.size >= GLOBAL_RESOLVE_CACHE_MAX) globalResolveCache.clear()
      globalResolveCache.set(cacheKey, { result: found, ts: Date.now() })
      if (found) return found
    }
    return resolve(basePaths[0]!, filePath)
  }
  const homeCandidate = resolve(homedir(), filePath)
  if (existsSync(homeCandidate)) return homeCandidate
  const rootCandidate = resolve('/', filePath)
  if (existsSync(rootCandidate)) return rootCandidate
  const commonFound = searchCommonDirs(filePath)
  if (commonFound) return commonFound
  // 全局 fallback：在所有已知工作区和附加目录中搜索
  // 预检模式（skipGlobalSearch）下跳过，只保留上面的快速 existsSync 判断
  if (!opts?.skipGlobalSearch) {
    const name = basename(filePath)
    const globalDirs = collectGlobalSearchDirs()
    for (const dir of globalDirs) {
      const candidate = resolve(dir, filePath)
      if (existsSync(candidate)) return candidate
    }
    for (const dir of globalDirs) {
      const foundInDir = searchFileInDir(dir, name)
      if (foundInDir) return foundInDir
    }
  }
  return resolve(filePath)
}

// ─── Office Open XML 预览 ───

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function parseXml(xml: string): Document {
  return new DOMParser().parseFromString(xml, 'application/xml')
}

function getElementsByLocalName(root: Node, localName: string): Element[] {
  const result: Element[] = []

  function walk(node: Node): void {
    const children = node.childNodes
    if (!children) return
    for (let i = 0; i < children.length; i++) {
      const child = children.item(i)
      if (child.nodeType === 1) {
        const element = child as Element
        if (element.localName === localName || element.nodeName === localName) {
          result.push(element)
        }
      }
      walk(child)
    }
  }

  walk(root)
  return result
}

function getDirectChildElementsByLocalName(root: Element | Document, localName: string): Element[] {
  const result: Element[] = []
  const children = root.childNodes
  if (!children) return result
  for (let i = 0; i < children.length; i++) {
    const child = children.item(i)
    if (child.nodeType !== 1) continue
    const element = child as Element
    if (element.localName === localName || element.nodeName === localName) {
      result.push(element)
    }
  }
  return result
}

function getFirstTextByLocalName(root: Element, localName: string): string {
  return getElementsByLocalName(root, localName)[0]?.textContent ?? ''
}

function readZipText(zip: AdmZip, path: string): string | null {
  const entry = zip.getEntry(path)
  return entry ? entry.getData().toString('utf-8') : null
}

function normalizeZipTarget(baseDir: string, target: string): string {
  const normalizedTarget = target.replace(/\\/g, '/')
  if (normalizedTarget.startsWith('/')) return normalizedTarget.slice(1)
  return pathPosix.normalize(pathPosix.join(baseDir, normalizedTarget))
}

function parseRelationships(zip: AdmZip, relsPath: string, baseDir: string): Map<string, string> {
  const relsXml = readZipText(zip, relsPath)
  const rels = new Map<string, string>()
  if (!relsXml) return rels

  const relsDoc = parseXml(relsXml)
  for (const rel of getElementsByLocalName(relsDoc, 'Relationship')) {
    const id = rel.getAttribute('Id')
    const target = rel.getAttribute('Target')
    if (!id || !target) continue
    rels.set(id, normalizeZipTarget(baseDir, target))
  }
  return rels
}

function parseSharedStrings(zip: AdmZip): string[] {
  const sharedXml = readZipText(zip, 'xl/sharedStrings.xml')
  if (!sharedXml) return []

  const doc = parseXml(sharedXml)
  return getElementsByLocalName(doc, 'si').map((si) => (
    getElementsByLocalName(si, 't').map((node) => node.textContent ?? '').join('')
  ))
}

function isDateNumFmtId(numFmtId: number): boolean {
  return (
    (numFmtId >= 14 && numFmtId <= 22) ||
    (numFmtId >= 27 && numFmtId <= 36) ||
    (numFmtId >= 45 && numFmtId <= 47) ||
    (numFmtId >= 50 && numFmtId <= 58)
  )
}

function isDateFormatCode(formatCode: string): boolean {
  const normalized = formatCode
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*]/g, '')
    .toLowerCase()
  return /[ymdhHsS]/.test(normalized)
}

function parseXlsxDateStyleIndexes(zip: AdmZip): Set<number> {
  const stylesXml = readZipText(zip, 'xl/styles.xml')
  const dateStyleIndexes = new Set<number>()
  if (!stylesXml) return dateStyleIndexes

  const doc = parseXml(stylesXml)
  const customFormats = new Map<number, string>()
  for (const numFmt of getElementsByLocalName(doc, 'numFmt')) {
    const id = Number(numFmt.getAttribute('numFmtId'))
    const code = numFmt.getAttribute('formatCode') ?? ''
    if (Number.isFinite(id) && code) customFormats.set(id, code)
  }

  const cellXfs = getElementsByLocalName(doc, 'cellXfs')[0]
  if (!cellXfs) return dateStyleIndexes

  getDirectChildElementsByLocalName(cellXfs, 'xf').forEach((xf, index) => {
    const numFmtId = Number(xf.getAttribute('numFmtId'))
    if (!Number.isFinite(numFmtId)) return
    const customFormatCode = customFormats.get(numFmtId)
    if (isDateNumFmtId(numFmtId) || (customFormatCode && isDateFormatCode(customFormatCode))) {
      dateStyleIndexes.add(index)
    }
  })

  return dateStyleIndexes
}

function formatExcelSerialDate(rawValue: string): string {
  const serial = Number(rawValue)
  if (!Number.isFinite(serial)) return rawValue

  const millis = Math.round((serial - 25569) * 86400 * 1000)
  const date = new Date(millis)
  if (Number.isNaN(date.getTime())) return rawValue

  const year = date.getUTCFullYear()
  if (year < 1900 || year > 9999) return rawValue

  const pad = (value: number) => String(value).padStart(2, '0')
  const dateText = `${year}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
  const hasTime = Math.abs(serial - Math.floor(serial)) > 0.000001
  if (!hasTime) return dateText
  return `${dateText} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
}

function columnIndexFromCellRef(cellRef: string): number {
  const letters = cellRef.match(/[A-Za-z]+/)?.[0]?.toUpperCase()
  if (!letters) return 0
  let index = 0
  for (const char of letters) {
    index = index * 26 + (char.charCodeAt(0) - 64)
  }
  return Math.max(0, index - 1)
}

function columnNameFromIndex(index: number): string {
  let value = index + 1
  let name = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    value = Math.floor((value - 1) / 26)
  }
  return name
}

function getXlsxCellText(cell: Element, sharedStrings: string[], dateStyleIndexes: Set<number>): string {
  const type = cell.getAttribute('t')
  if (type === 'inlineStr') {
    return getElementsByLocalName(cell, 't').map((node) => node.textContent ?? '').join('')
  }

  const value = getFirstTextByLocalName(cell, 'v')
  if (!value) return ''

  if (type === 's') {
    const sharedIndex = Number(value)
    return Number.isInteger(sharedIndex) ? sharedStrings[sharedIndex] ?? '' : ''
  }
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE'

  const styleIndex = Number(cell.getAttribute('s'))
  if (!type && Number.isInteger(styleIndex) && dateStyleIndexes.has(styleIndex)) {
    return formatExcelSerialDate(value)
  }

  return value
}

function parseXlsxSheetRows(
  zip: AdmZip,
  sheetPath: string,
  sharedStrings: string[],
  dateStyleIndexes: Set<number>,
): { rows: string[][]; truncatedRows: boolean; truncatedColumns: boolean } {
  const sheetXml = readZipText(zip, sheetPath)
  if (!sheetXml) return { rows: [], truncatedRows: false, truncatedColumns: false }

  const doc = parseXml(sheetXml)
  const rows: string[][] = []
  let truncatedRows = false
  let truncatedColumns = false

  for (const row of getElementsByLocalName(doc, 'row')) {
    if (rows.length >= MAX_XLSX_ROWS) {
      truncatedRows = true
      break
    }

    const values: string[] = []
    for (const cell of getDirectChildElementsByLocalName(row, 'c')) {
      const cellRef = cell.getAttribute('r') ?? ''
      const colIndex = columnIndexFromCellRef(cellRef)
      if (colIndex >= MAX_XLSX_COLUMNS) {
        truncatedColumns = true
        continue
      }
      values[colIndex] = getXlsxCellText(cell, sharedStrings, dateStyleIndexes)
    }

    while (values.length > 0 && !values[values.length - 1]) values.pop()
    if (values.some((value) => value.trim().length > 0)) rows.push(values)
  }

  return { rows, truncatedRows, truncatedColumns }
}

function renderXlsxTable(rows: string[][]): string {
  if (rows.length === 0) {
    return '<div class="office-empty">这个工作表没有可预览的数据</div>'
  }

  const columnCount = Math.max(...rows.map((row) => row.length), 1)
  const headerCells = Array.from({ length: columnCount }, (_, index) => (
    `<th>${escapeHtml(columnNameFromIndex(index))}</th>`
  )).join('')
  const bodyRows = rows.map((row, rowIndex) => {
    const cells = Array.from({ length: columnCount }, (_, index) => (
      `<td>${escapeHtml(row[index] ?? '')}</td>`
    )).join('')
    return `<tr><th class="office-row-heading">${rowIndex + 1}</th>${cells}</tr>`
  }).join('')

  return `<div class="office-table-wrap"><table><thead><tr><th></th>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`
}

function convertXlsxToHtml(filePath: string, resolvedPath: string): OfficePreviewResult {
  const zip = new AdmZip(resolvedPath)
  const workbookXml = readZipText(zip, 'xl/workbook.xml')
  if (!workbookXml) throw new Error('Invalid XLSX: workbook.xml missing')

  const workbookDoc = parseXml(workbookXml)
  const relationships = parseRelationships(zip, 'xl/_rels/workbook.xml.rels', 'xl')
  const sharedStrings = parseSharedStrings(zip)
  const dateStyleIndexes = parseXlsxDateStyleIndexes(zip)
  const sheets = getElementsByLocalName(workbookDoc, 'sheet')

  let truncatedSheets = false
  let truncatedRows = false
  let truncatedColumns = false
  const textParts: string[] = []
  const htmlParts: string[] = []

  sheets.slice(0, MAX_XLSX_SHEETS).forEach((sheet, sheetIndex) => {
    const name = sheet.getAttribute('name') || `Sheet ${sheetIndex + 1}`
    const relationshipId = sheet.getAttribute('r:id') ?? sheet.getAttribute('id')
    const sheetPath = relationshipId ? relationships.get(relationshipId) : undefined
    if (!sheetPath) return

    const parsed = parseXlsxSheetRows(zip, sheetPath, sharedStrings, dateStyleIndexes)
    truncatedRows ||= parsed.truncatedRows
    truncatedColumns ||= parsed.truncatedColumns
    textParts.push(`[${name}]`)
    textParts.push(...parsed.rows.map((row) => row.join('\t')))
    htmlParts.push(`<section class="office-sheet"><h3>${escapeHtml(name)}</h3>${renderXlsxTable(parsed.rows)}</section>`)
  })

  if (htmlParts.length === 0) {
    throw new Error('Invalid XLSX: no worksheet data resolved')
  }

  truncatedSheets = sheets.length > MAX_XLSX_SHEETS
  const notices = [
    truncatedSheets ? `仅显示前 ${MAX_XLSX_SHEETS} 个工作表` : null,
    truncatedRows ? `每个工作表最多显示 ${MAX_XLSX_ROWS} 行` : null,
    truncatedColumns ? `每行最多显示 ${MAX_XLSX_COLUMNS} 列` : null,
  ].filter(Boolean)
  const noticeHtml = notices.length > 0
    ? `<div class="office-preview-notice">${escapeHtml(notices.join('，'))}</div>`
    : ''
  const title = escapeHtml(basename(filePath))
  const html = `<div class="office-preview office-preview-spreadsheet"><div class="office-preview-title">${title}</div>${noticeHtml}${htmlParts.join('')}</div>`

  return {
    resolvedPath,
    kind: 'spreadsheet',
    html,
    text: textParts.join('\n').trim(),
  }
}

function getPptxSlidePaths(zip: AdmZip): string[] {
  const presentationXml = readZipText(zip, 'ppt/presentation.xml')
  const relationships = parseRelationships(zip, 'ppt/_rels/presentation.xml.rels', 'ppt')
  if (presentationXml) {
    const doc = parseXml(presentationXml)
    const slidePaths = getElementsByLocalName(doc, 'sldId')
      .map((slide) => slide.getAttribute('r:id') ?? slide.getAttribute('id'))
      .map((relationshipId) => relationshipId ? relationships.get(relationshipId) : undefined)
      .filter((path): path is string => Boolean(path))
    if (slidePaths.length > 0) return slidePaths
  }

  return zip.getEntries()
    .map((entry) => entry.entryName)
    .filter((entryName) => /^ppt\/slides\/slide\d+\.xml$/.test(entryName))
    .sort((a, b) => {
      const aIndex = Number(a.match(/slide(\d+)\.xml$/)?.[1] ?? 0)
      const bIndex = Number(b.match(/slide(\d+)\.xml$/)?.[1] ?? 0)
      return aIndex - bIndex
    })
}

function getPptxSlideText(zip: AdmZip, slidePath: string): string[] {
  const slideXml = readZipText(zip, slidePath)
  if (!slideXml) return []

  const doc = parseXml(slideXml)
  return getElementsByLocalName(doc, 'p')
    .map((paragraph) => getElementsByLocalName(paragraph, 't').map((textNode) => textNode.textContent ?? '').join('').trim())
    .filter(Boolean)
}

function convertPptxToHtml(filePath: string, resolvedPath: string): OfficePreviewResult {
  const zip = new AdmZip(resolvedPath)
  const slidePaths = getPptxSlidePaths(zip)
  const visibleSlidePaths = slidePaths.slice(0, MAX_PPTX_SLIDES)
  const textParts: string[] = []
  const slideHtml = visibleSlidePaths.map((slidePath, index) => {
    const lines = getPptxSlideText(zip, slidePath)
    textParts.push(`幻灯片 ${index + 1}`)
    textParts.push(...lines)
    const title = lines[0] || '（无标题）'
    const body = lines.length > 1
      ? `<ul>${lines.slice(1).map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`
      : '<div class="office-empty">这页没有更多可提取文本</div>'
    return `<section class="office-slide"><div class="office-slide-index">幻灯片 ${index + 1}</div><h3>${escapeHtml(title)}</h3>${body}</section>`
  }).join('')

  const noticeHtml = slidePaths.length > MAX_PPTX_SLIDES
    ? `<div class="office-preview-notice">仅显示前 ${MAX_PPTX_SLIDES} 页幻灯片</div>`
    : ''
  const emptyHtml = slideHtml || '<div class="office-empty">这个 PPTX 没有可提取的文本内容</div>'
  const title = escapeHtml(basename(filePath))
  const html = `<div class="office-preview office-preview-presentation"><div class="office-preview-title">${title}</div>${noticeHtml}${emptyHtml}</div>`

  return {
    resolvedPath,
    kind: 'presentation',
    html,
    text: textParts.join('\n').trim(),
  }
}

// ─── 导出：内联预览 API ───

/** 解析文件路径并读取内容（供内联文本/代码预览使用） */
export interface FilePreviewVersion {
  /** 内容版本：mtime+size 可快速判断外部写入，hash 用于同时间戳写入的保险。 */
  revision: string
  mtimeMs: number
  size: number
  hash: string
}

function buildFilePreviewVersion(filePath: string, content: Buffer | string, stat: { mtimeMs: number; size: number }): FilePreviewVersion {
  return {
    revision: `${stat.mtimeMs}:${stat.size}`,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    hash: createHash('sha256').update(content).digest('hex'),
  }
}

export function resolveAndReadFile(filePath: string, basePaths?: string[]): { resolvedPath: string; content: string; version: FilePreviewVersion } | null {
  const safePath = resolveTargetPath(filePath, basePaths)
  if (!existsSync(safePath)) return null
  try {
    const st = statSync(safePath)
    if (st.size > MAX_FILE_SIZE) return null
    const content = readFileSync(safePath, 'utf-8')
    return { resolvedPath: safePath, content, version: buildFilePreviewVersion(safePath, content, st) }
  } catch {
    return null
  }
}

/** 仅解析文件路径（不读取内容），供图片等用 profer-file:// 协议加载的场景使用 */
export function resolveFilePath(filePath: string, basePaths?: string[], opts?: { skipGlobalSearch?: boolean }): string | null {
  const safePath = resolveTargetPath(filePath, basePaths, opts)
  return existsSync(safePath) ? safePath : null
}

/** 常见图片扩展名 → MIME 映射（用于 readFileAsDataUrl 组装 data URL） */
const IMAGE_MIME_MAP: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
}

/**
 * 读取文件为 base64 data URL（供移动端预览图片等二进制文件）。
 * 桌面端图片预览走 profer-file:// 自定义协议 URL，移动端无法加载该协议，
 * 必须把内容直接以 data URL 形式经 WS 传输给客户端渲染。
 * 复用 resolveTargetPath 的绝对/相对路径解析与 MAX_FILE_SIZE 体积限制。
 */
export function readFileAsDataUrl(filePath: string, basePaths?: string[]): { resolvedPath: string; dataUrl: string; version: FilePreviewVersion } | null {
  const safePath = resolveTargetPath(filePath, basePaths)
  if (!existsSync(safePath)) return null
  try {
    const st = statSync(safePath)
    if (st.size > MAX_FILE_SIZE) return null
    const ext = basename(safePath).split('.').pop()?.toLowerCase() ?? ''
    const mime = IMAGE_MIME_MAP[ext] ?? 'application/octet-stream'
    const buffer = readFileSync(safePath)
    return { resolvedPath: safePath, dataUrl: `data:${mime};base64,${buffer.toString('base64')}`, version: buildFilePreviewVersion(safePath, buffer, st) }
  } catch {
    return null
  }
}

/** 为内联 PDF 预览生成临时 HTML 文件（使用 profer-file:// 加载 PDF，无体积膨胀） */
export async function preparePdfPreview(filePath: string, basePaths?: string[]): Promise<{ resolvedPath: string; tmpHtmlUrl: string } | null> {
  const safePath = resolveTargetPath(filePath, basePaths)
  if (!existsSync(safePath)) return null
  const st = statSync(safePath)
  if (st.size > MAX_FILE_SIZE) return null

  let fileUrl: string
  let pdfScriptUrl: string
  let pdfWorkerUrl: string
  let standardFontDataUrl: string
  let registerFilePath: (path: string) => string
  try {
    const { registerProferDirectoryPath, registerProferFilePath } = await import('./local-file-protocol')
    registerFilePath = registerProferFilePath
    fileUrl = registerProferFilePath(safePath)
    pdfScriptUrl = registerProferFilePath(require.resolve(`${PDFJS_PACKAGE}/build/pdf.min.mjs`))
    pdfWorkerUrl = registerProferFilePath(require.resolve(`${PDFJS_PACKAGE}/build/pdf.worker.min.mjs`))
    const pdfPackageDir = dirname(require.resolve(`${PDFJS_PACKAGE}/package.json`))
    standardFontDataUrl = `${registerProferDirectoryPath(join(pdfPackageDir, 'standard_fonts'))}/`
  } catch (err) {
    console.error('[file-preview] preparePdfPreview asset resolution failed:', err)
    return null
  }

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { background: transparent; overflow: auto; padding: 16px; }
  #c { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; width: fit-content; min-width: 100%; }
  #c canvas { box-shadow: 0 2px 8px rgba(0,0,0,0.15); margin: 0 auto; display: block; }
  .loading { color: #888; font: 12px/1.5 system-ui; padding: 40px; text-align: center; width: 100%; }
  .error { color: #f87171; font: 12px/1.5 system-ui; padding: 20px; text-align: center; width: 100%; }
  .page-info { color: #888; font: 11px/1.5 system-ui; text-align: center; padding: 4px; width: 100%; }
</style>
</head><body>
  <div class="loading" id="c">正在加载 PDF...</div>
  <script type="module">
    const container = document.getElementById('c');
    const fileUrl = ${JSON.stringify(fileUrl)};
    const pdfScriptUrl = ${JSON.stringify(pdfScriptUrl)};
    const pdfWorkerUrl = ${JSON.stringify(pdfWorkerUrl)};
    const standardFontDataUrl = ${JSON.stringify(standardFontDataUrl)};
    const STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
    let stepIdx = 2;
    let pdfDoc = null;

    function notifyZoom() {
      window.parent.postMessage({ type: 'pdf-zoom-changed', zoom: Math.round(STEPS[stepIdx] * 100) }, '*');
    }

    async function renderPages(pageNumbers) {
      if (!pdfDoc) return;
      container.innerHTML = '';
      const userScale = STEPS[stepIdx];
      const dpr = window.devicePixelRatio || 1;
      for (const i of pageNumbers) {
        const page = await pdfDoc.getPage(i);
        const vp = page.getViewport({ scale: userScale * dpr });
        const canvas = document.createElement('canvas');
        canvas.width = vp.width; canvas.height = vp.height;
        canvas.style.width = (vp.width / dpr) + 'px';
        canvas.style.height = (vp.height / dpr) + 'px';
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
        container.appendChild(canvas);
      }
      const info = document.createElement('div');
      info.className = 'page-info';
      info.textContent = '共 ' + pdfDoc.numPages + ' 页';
      container.appendChild(info);
      notifyZoom();
    }

    async function renderAll() { return renderPages(Array.from({ length: pdfDoc?.numPages || 0 }, (_, i) => i + 1)); }

    window.addEventListener('message', async (e) => {
      if (e.data?.type === 'pdf-zoom') {
        if (e.data.direction === 'in' && stepIdx < STEPS.length - 1) { stepIdx++; renderAll(); }
        if (e.data.direction === 'out' && stepIdx > 0) { stepIdx--; renderAll(); }
      }
      // 隐藏 Agent renderer 使用此窄消息协议逐页渲染；普通人类预览不会发送它。
      if (e.data?.type === 'agent-preview:select-pdf-page') {
        const page = Number(e.data.page);
        if (!Number.isInteger(page) || page < 1 || !pdfDoc || page > pdfDoc.numPages) return;
        await renderPages([page]);
        window.parent.postMessage({ type: 'agent-preview:pdf-page-rendered', page }, '*');
      }
    });

    try {
      const pdfjsLib = await import(pdfScriptUrl);
      pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      pdfDoc = await pdfjsLib.getDocument({
        url: fileUrl,
        standardFontDataUrl,
      }).promise;
      await renderAll();
      window.parent.postMessage({ type: 'agent-preview:pdf-ready', pageCount: pdfDoc.numPages }, '*');
    } catch (err) {
      container.innerHTML = '<div class="error">PDF 加载失败: ' + err.message + '<\\/div>';
    }
  <\/script>
<\/body><\/html>`
  const tmpHtmlPath = writeTempHtml(html)
  const tmpHtmlUrl = registerFilePath(tmpHtmlPath)
  return { resolvedPath: safePath, tmpHtmlUrl }
}

/** 将 DOCX 文件转换为 HTML（供内联预览使用） */
export async function convertDocxToHtml(filePath: string, basePaths?: string[]): Promise<{ resolvedPath: string; html: string } | null> {
  const safePath = resolveTargetPath(filePath, basePaths)
  if (!existsSync(safePath)) return null
  try {
    const st = statSync(safePath)
    if (st.size > MAX_FILE_SIZE) return null
    const mammoth = await import('mammoth')
    const result = await mammoth.convertToHtml({ path: safePath })
    return { resolvedPath: safePath, html: result.value }
  } catch (err) {
    console.error('[file-preview] convertDocxToHtml failed:', err)
    return null
  }
}

function renderOfficeTextFallback(filePath: string, text: string, kind: OfficePreviewResult['kind']): string {
  const title = escapeHtml(basename(filePath))
  const paragraphs = text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
  const body = paragraphs.length > 0
    ? paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`).join('')
    : '<div class="office-empty">没有可提取的文本内容</div>'
  return `<div class="office-preview office-preview-${kind}"><div class="office-preview-title">${title}</div>${body}</div>`
}

/** 将 XLSX/PPTX 转成可内联展示的 HTML 预览 */
export async function convertOfficeToHtml(filePath: string, basePaths?: string[]): Promise<OfficePreviewResult | null> {
  const safePath = resolveTargetPath(filePath, basePaths)
  if (!existsSync(safePath)) return null

  try {
    const st = statSync(safePath)
    if (st.size > MAX_FILE_SIZE) return null

    const ext = extname(safePath).toLowerCase()
    if (ext === '.xlsx') return convertXlsxToHtml(filePath, safePath)
    if (ext === '.pptx') return convertPptxToHtml(filePath, safePath)
    return null
  } catch (err) {
    console.error('[file-preview] convertOfficeToHtml structured preview failed:', err)
    try {
      const officeParser = await import('officeparser')
      const text = await officeParser.parseOfficeAsync(safePath)
      const ext = extname(safePath).toLowerCase()
      const kind: OfficePreviewResult['kind'] = ext === '.pptx' ? 'presentation' : 'spreadsheet'
      return {
        resolvedPath: safePath,
        kind,
        html: renderOfficeTextFallback(filePath, text, kind),
        text,
      }
    } catch (fallbackErr) {
      console.error('[file-preview] convertOfficeToHtml text fallback failed:', fallbackErr)
      return null
    }
  }
}
