import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@profer/shared'
import { collectLiveToolImages } from './live-tool-images'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=='
const GIF = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
const WEBP = 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA='

const startedAt = 1_800_000_000_000
let serial = 0

function claudeUser(content: unknown, extra: Record<string, unknown> = {}): SDKMessage {
  serial += 1
  return {
    type: 'user',
    uuid: `user-${serial}`,
    parent_tool_use_id: null,
    message: { content },
    ...extra,
  } as unknown as SDKMessage
}

function claudeImage(data: string, mediaType = 'image/png', extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data }, ...extra }
}

function toolResult(toolUseId: string, content: unknown, extra: Record<string, unknown> = {}): SDKMessage {
  return claudeUser([{ type: 'tool_result', tool_use_id: toolUseId, content }], extra)
}

function claudePngMessage(id: string, extra: Record<string, unknown> = {}): SDKMessage {
  return toolResult(id, [claudeImage(PNG)], extra)
}

describe('collectLiveToolImages', () => {
  test('Claude 工具结果的 image 块按旧到新收集，位置变化得到不同 id', () => {
    const images = collectLiveToolImages([
      claudePngMessage('call-1'),
      toolResult('call-2', [claudeImage(JPEG, 'image/jpeg'), claudeImage(PNG)]),
    ])
    expect(images.map((image) => image.id)).toEqual(['call-1:0', 'call-2:0', 'call-2:1'])
    expect(images[0]!.src).toBe(`data:image/png;base64,${PNG}`)
    expect(images[1]!.src).toBe(`data:image/jpeg;base64,${JPEG}`)
  })

  test('Pi 工具结果的 image 块使用原始 data 与 mimeType', () => {
    const images = collectLiveToolImages([
      toolResult('pi-1', [{ type: 'image', data: PNG, mimeType: 'image/png' }]),
      toolResult('pi-2', [{ type: 'image', data: WEBP, mimeType: 'image/webp' }]),
      toolResult('pi-4', [{ type: 'image', data: GIF, mimeType: 'image/gif' }]),
    ])
    expect(images.map((image) => image.src)).toEqual([
      `data:image/png;base64,${PNG}`,
      `data:image/webp;base64,${WEBP}`,
      `data:image/gif;base64,${GIF}`,
    ])
  })

  test('命令输出的 JSON 即使伪装成 SDK 图片块，也不是模型看到的图片', () => {
    expect(collectLiveToolImages([toolResult('bash', JSON.stringify([claudeImage(PNG)]))])).toEqual([])
  })

  test('同一 tool_use_id 的重复投递与流式替换按位置去重并保留首次位置', () => {
    const images = collectLiveToolImages([
      claudePngMessage('call-1'),
      toolResult('call-1', [claudeImage(PNG)]),
      toolResult('call-2', [claudeImage(JPEG, 'image/jpeg'), claudeImage(PNG)]),
      toolResult('call-2', [claudeImage(JPEG, 'image/jpeg'), claudeImage(PNG)]),
    ])
    expect(images.map((image) => image.id)).toEqual(['call-1:0', 'call-2:0', 'call-2:1'])
  })

  test('同一 tool_use_id 的流式 result 换图时更新同一位置的图像内容', () => {
    const images = collectLiveToolImages([
      toolResult('call-1', [claudeImage(PNG)]),
      toolResult('call-1', [claudeImage(PNG), claudeImage(JPEG, 'image/jpeg')]),
      claudePngMessage('call-2'),
    ])
    expect(images.map((image) => image.id)).toEqual(['call-1:0', 'call-1:1', 'call-2:0'])
    expect(images[1]!.src).toBe(`data:image/jpeg;base64,${JPEG}`)
  })

  test('普通用户附件、正文图片标记、details 里的本地路径都不进入相册，也不改动消息正文', () => {
    const messages: SDKMessage[] = [
      claudeUser([
        { type: 'text', text: '看看这张图 [PROFER_IMAGE_ATTACHMENT:{"localPath":"/tmp/a.png","filename":"a.png","mediaType":"image/png"}]' },
        claudeImage(PNG),
      ]),
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: '![x](data:image/png;base64,AAAA)' }] } } as unknown as SDKMessage,
      claudeUser([{ type: 'text', text: `data:image/png;base64,${PNG}` }]),
      toolResult('read-1', [{ type: 'text', text: 'ok' }], { tool_use_result: { image: { localPath: '/tmp/a.png', filename: 'a.png', mediaType: 'image/png' } } }),
      toolResult('image-view', [{ type: 'text', text: '[PROMA_IMAGE_ATTACHMENT:{"localPath":"/tmp/b.png","filename":"b.png","mediaType":"image/png"}]' }]),
    ]
    const before = JSON.stringify(messages)
    expect(collectLiveToolImages(messages)).toEqual([])
    expect(JSON.stringify(messages)).toBe(before)
  })

  test('空 data、伪造 MIME、非位图类型、URL/文件 source、非 base64 文本都被排除', () => {
    const messages: SDKMessage[] = [
      toolResult('empty', [{ type: 'image', data: '', mimeType: 'image/png' }]),
      toolResult('svg', [{ type: 'image', data: PNG, mimeType: 'image/svg+xml' }]),
      toolResult('html', [{ type: 'image', data: PNG, mimeType: 'text/html' }]),
      toolResult('spoof', [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }]),
      toolResult('mismatch', [{ type: 'image', data: PNG, mimeType: 'image/webp' }]),
      toolResult('url', [claudeImage('https://example.com/a.png')]),
      toolResult('file', [{ type: 'image', source: { type: 'file', file_id: 'f1' } }]),
      toolResult('url-source', [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }]),
      toolResult('data-uri', [{ type: 'image', data: `data:image/png;base64,${PNG}`, mimeType: 'image/png' }]),
      toolResult('bad-chars', [{ type: 'image', data: '不是 base64', mimeType: 'image/png' }]),
      toolResult('pdf', [{ type: 'image', data: JPEG, mimeType: 'application/pdf' }]),
    ]
    expect(collectLiveToolImages(messages)).toEqual([])
  })

  test('允许四类位图 MIME 与 jpg 别名；声明类型须与实际内容一致', () => {
    const images = collectLiveToolImages([
      toolResult('a', [{ type: 'image', data: JPEG, mimeType: 'image/jpg' }]),
      toolResult('b', [{ type: 'image', data: JPEG, mimeType: 'IMAGE/JPEG' }]),
      toolResult('c', [{ type: 'image', source: { type: 'base64', media_type: 'image/gif', data: GIF } }]),
      toolResult('d', [{ type: 'image', data: WEBP, mimeType: 'image/webp' }]),
    ])
    expect(images.map((image) => image.src)).toEqual([
      `data:image/jpeg;base64,${JPEG}`,
      `data:image/jpeg;base64,${JPEG}`,
      `data:image/gif;base64,${GIF}`,
      `data:image/webp;base64,${WEBP}`,
    ])
  })

  test('子 Agent、历史重放与空 tool_use_id 的工具结果不进入相册', () => {
    const messages: SDKMessage[] = [
      toolResult('sub', [claudeImage(PNG)], { parent_tool_use_id: 'parent-1' }),
      toolResult('replay', [claudeImage(PNG)], { isReplay: true }),
      claudeUser([{ type: 'tool_result', tool_use_id: '', content: [claudeImage(PNG)] }]),
      claudeUser([{ type: 'tool_result', content: [claudeImage(PNG)] }]),
    ]
    expect(collectLiveToolImages(messages)).toEqual([])
  })

  test('文本流更新时不重复解析同一张工具图片', () => {
    const result = claudePngMessage('read')
    expect(collectLiveToolImages([result])[0]).toBe(collectLiveToolImages([result, { type: 'system' }])[0])
  })

  test('startedAt 之前的旧结果被排除；起点时刻及之后的结果保留；队列输入不切掉本轮已收集的图片', () => {
    const messages: SDKMessage[] = [
      claudeUser([{ type: 'text', text: '第一轮' }], { uuid: 'old-user', _createdAt: startedAt - 2000 }),
      claudePngMessage('old', { _createdAt: startedAt - 1000 }),
      claudePngMessage('boundary', { _createdAt: startedAt }),
      claudePngMessage('old-untimed'),
      claudeUser([{ type: 'text', text: '本轮追加输入' }], { uuid: 'queued', _createdAt: startedAt + 500 }),
      claudePngMessage('new', { _createdAt: startedAt + 600 }),
    ]
    expect(collectLiveToolImages(messages, startedAt).map((image) => image.id))
      .toEqual(['boundary:0', 'old-untimed:0', 'new:0'])
    // 起点之前的结果排在队列输入之后仍被排除，位置与时间戳两条判据互补
    const lateOld: SDKMessage[] = [
      claudeUser([{ type: 'text', text: '本轮追加输入' }], { uuid: 'queued', _createdAt: startedAt + 500 }),
      claudePngMessage('late-old', { _createdAt: startedAt - 1 }),
      claudePngMessage('new', { _createdAt: startedAt + 600 }),
    ]
    expect(collectLiveToolImages(lateOld, startedAt).map((image) => image.id)).toEqual(['new:0'])
  })

  test('没有起点时间时新的用户输入隐式切轮，之前的结果和之后迟到的同一位置都不进入当前轮', () => {
    const messages: SDKMessage[] = [
      claudeUser([{ type: 'text', text: '第一轮' }]),
      claudePngMessage('old'),
      claudePngMessage('old-after-queue'),
      claudeUser([{ type: 'text', text: '新输入' }]),
      claudePngMessage('old-after-queue'),
      claudePngMessage('new'),
    ]
    expect(collectLiveToolImages(messages).map((image) => image.id)).toEqual(['new:0'])
  })

  test('isReplay 或时间戳早于起点的结果即使排在起点之后也不展示', () => {
    const messages: SDKMessage[] = [
      toolResult('replay', [claudeImage(PNG)], { isReplay: true, _createdAt: startedAt + 50 }),
      toolResult('old-ts', [claudeImage(PNG)], { _createdAt: startedAt - 20 }),
      toolResult('fresh', [claudeImage(PNG)], { _createdAt: startedAt + 20 }),
    ]
    expect(collectLiveToolImages(messages, startedAt).map((image) => image.id)).toEqual(['fresh:0'])
  })

  test('文本型 tool_result、嵌套 tool_result 与 document 块不进入相册', () => {
    const messages: SDKMessage[] = [
      toolResult('text', [{ type: 'text', text: '![x](data:image/png;base64,AAAA) [PROFER_IMAGE_ATTACHMENT:{"localPath":"/tmp/a.png","filename":"a.png","mediaType":"image/png"}]' }]),
      toolResult('nested', [{ type: 'tool_result', content: [claudeImage(PNG)] }]),
      toolResult('doc', [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: JPEG } }]),
    ]
    expect(collectLiveToolImages(messages)).toEqual([])
  })
})
