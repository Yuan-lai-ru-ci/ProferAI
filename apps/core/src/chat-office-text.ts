import { inflateRawSync } from 'node:zlib'
import { decodeXmlEntities } from '../../../packages/office-engine/src/ooxml-zip-reader'

const MAX_XML = 2 * 1024 * 1024
const MAX_ARCHIVE_XML = 8 * 1024 * 1024
const MAX_TEXT = 500_000
const contentPart = /^(?:word\/(?:document|footnotes|endnotes)\.xml|ppt\/slides\/slide\d+\.xml|xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml|content\.xml)$/

/** Read only display XML, without extracting paths or loading linked resources. */
export function extractChatOfficeText(zip: Buffer): string {
  const fail = () => new Error('Office 附件容器无效或超过解析限制')
  let end = -1
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50 && i + 22 + zip.readUInt16LE(i + 20) === zip.length) { end = i; break }
  }
  if (end < 0 || zip.readUInt16LE(end + 4) || zip.readUInt16LE(end + 6)) throw fail()
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  if (count > 4096 || count !== zip.readUInt16LE(end + 8) || at + zip.readUInt32LE(end + 12) !== end) throw fail()
  const directory = at
  const parts = new Map<string, string>()
  let total = 0
  for (let index = 0; index < count; index++) {
    if (at + 46 > end || zip.readUInt32LE(at) !== 0x02014b50) throw fail()
    const flags = zip.readUInt16LE(at + 8), method = zip.readUInt16LE(at + 10)
    const compressed = zip.readUInt32LE(at + 20), inflated = zip.readUInt32LE(at + 24)
    const nameSize = zip.readUInt16LE(at + 28), offset = zip.readUInt32LE(at + 42)
    const name = zip.toString('utf8', at + 46, at + 46 + nameSize)
    at += 46 + nameSize + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
    if (at > end) throw fail()
    if (!contentPart.test(name)) continue
    if (parts.has(name) || flags & 1 || inflated > MAX_XML || (total += inflated) > MAX_ARCHIVE_XML || offset + 30 > directory || zip.readUInt32LE(offset) !== 0x04034b50) throw fail()
    const from = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28)
    if (from + compressed > directory || (method === 0 && compressed !== inflated) || (method !== 0 && method !== 8)) throw fail()
    const bytes = zip.subarray(from, from + compressed)
    const xml = method === 8 ? inflateRawSync(bytes, { maxOutputLength: Math.max(1, inflated) }) : bytes
    if (xml.length !== inflated || /<!DOCTYPE|<!ENTITY/i.test(xml.toString('utf8'))) throw fail()
    parts.set(name, xml.toString('utf8'))
  }
  if (at !== end) throw fail()
  const strings = [...(parts.get('xl/sharedStrings.xml') ?? '').matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)].map(match => textNodes(match[1]!))
  const output: string[] = []
  let length = 0
  for (const [name, xml] of [...parts].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))) {
    if (name === 'xl/sharedStrings.xml') continue
    const text = name.startsWith('xl/worksheets/')
      ? worksheetText(xml, strings, MAX_TEXT - length)
      : name === 'content.xml'
        ? [...xml.matchAll(/<text:(?:p|h)(?=\s|>)[^>]*>([\s\S]*?)<\/text:(?:p|h)>/g)].map(match => decodeXmlEntities(match[1]!.replace(/<[^>]*>/g, ''))).join('\n')
        : textNodes(xml)
    if (text.trim()) { const bounded = text.slice(0, MAX_TEXT - length); output.push(bounded); length += bounded.length }
    if (length >= MAX_TEXT) break
  }
  const result = output.join('\n').trim().slice(0, MAX_TEXT)
  if (!result) throw new Error('Office 附件未提取到可读文本')
  return result
}

function textNodes(xml: string): string {
  return [...xml.matchAll(/<(?:[aw]:)?t(?=\s|>)[^>]*>([^<]*)<\/(?:[aw]:)?t>/g)]
    .map(match => decodeXmlEntities(match[1]!)).join(' ')
}

function worksheetText(xml: string, strings: string[], limit: number): string {
  let output = ''
  for (const match of xml.matchAll(/<c(?=\s|>)([^>]*)>([\s\S]*?)<\/c>/g)) {
    const value = /<v>([^<]*)<\/v>/.exec(match[2]!)?.[1]
    const text = /\bt=["']s["']/.test(match[1]!) && value !== undefined ? strings[Number(value)] ?? '' : value ?? textNodes(match[2]!)
    output += text.slice(0, limit - output.length)
    if (output.length >= limit) break
    output += '\t'
  }
  return output
}
