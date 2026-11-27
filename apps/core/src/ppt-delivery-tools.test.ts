import { expect, test } from 'bun:test'
import type { CoreHostFilePort } from './host-tools'
import { auditPptDeliveryFile, loadCorePiPptTools } from './ppt-delivery-tools'

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buf) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** 测试用最小 ZIP（stored），只需被 OOXML 读取器按中央目录识别。 */
function storedZip(entries: Array<{ name: string; data: string }>): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8'), data = Buffer.from(entry.data, 'utf8'), crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42)
    const record = Buffer.concat([local, name, data])
    locals.push(record); centrals.push(Buffer.concat([central, name]))
    offset += record.length
  }
  const centralDirectory = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDirectory, eocd])
}

function filePort(bytes: Buffer, calls: string[] = []): CoreHostFilePort {
  return {
    readAuthorizedFile: async (path, maxBytes, signal) => {
      signal.throwIfAborted()
      if (bytes.length > maxBytes) throw new Error('文件超过大小限制')
      calls.push(path)
      return { name: '/core/session/deck.pptx', bytes }
    },
  }
}

test('Core PPT 审计只读授权文件并复用共享验收规则', async () => {
  const deck = storedZip([
    { name: 'ppt/slides/slide1.xml', data: '<a:blip/><a:t>增长</a:t><c:chart/>' },
    { name: 'ppt/media/a.png', data: 'png' },
    { name: 'ppt/charts/chart1.xml', data: '<c:chart/>' },
  ])
  const calls: string[] = []
  const audit = await auditPptDeliveryFile({ files: filePort(deck, calls), signal: new AbortController().signal }, 'output/report.pptx')
  expect(calls).toEqual(['output/report.pptx'])
  expect(audit).toMatchObject({ filePath: '/core/session/deck.pptx', slideCount: 1, mediaCount: 1, chartCount: 1, needsRevision: false })

  const denied: CoreHostFilePort = { readAuthorizedFile: async () => { throw new Error('文件不存在或未授权') } }
  await expect(auditPptDeliveryFile({ files: denied, signal: new AbortController().signal }, '../outside.pptx')).rejects.toThrow('未授权')
})

test('Pi PPT 工具按禁用项过滤，并可真实执行审计', async () => {
  const deck = storedZip([{ name: 'ppt/slides/slide1.xml', data: '<p:sp/><a:t>一</a:t><a:t>二</a:t><a:t>三</a:t><a:t>四</a:t><a:t>五</a:t>' }])
  const tools = await loadCorePiPptTools({ files: filePort(deck), signal: new AbortController().signal, disabledTools: ['plan_ppt_visuals'] })
  expect(tools.map(tool => tool.name)).toEqual(['mcp__ppt-delivery__audit_ppt_delivery'])

  const tool = tools[0] as unknown as { execute: (...args: unknown[]) => Promise<unknown> }
  const output = await tool.execute('call-1', { filePath: 'output/report.pptx' }, undefined, undefined, undefined)
  const text = (output as { content: Array<{ text: string }> }).content[0]!.text
  const payload = JSON.parse(text) as { needsRevision: boolean; reasons: string[]; slideCount: number }
  expect(payload).toMatchObject({ needsRevision: true, slideCount: 1 })
  expect(payload.reasons.join('|')).toContain('模板化形状输出')
})
