import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadCorePiImageOutputTools, type CoreImageOutputToolContext } from './image-output-tools'

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fixture')])

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'profer-core-image-output-'))
  const cwd = join(root, 'session'), storage = join(root, 'workbench'), shared = join(root, 'shared')
  mkdirSync(cwd); mkdirSync(storage); mkdirSync(shared)
  writeFileSync(join(cwd, 'chart.png'), png)
  writeFileSync(join(shared, 'photo.png'), png)
  writeFileSync(join(cwd, 'notes.txt'), 'not an image')
  const context = (extra: Partial<CoreImageOutputToolContext> = {}): CoreImageOutputToolContext => ({
    agentCwd: cwd, storageDir: storage, allowedRoots: [shared], signal: new AbortController().signal, ...extra,
  })
  return { root, context }
}

async function execute(context: CoreImageOutputToolContext, path: unknown) {
  const tools = await loadCorePiImageOutputTools(context)
  expect(tools).toHaveLength(1)
  expect(tools[0]!.name).toBe('send_local_image')
  const tool = tools[0] as unknown as { execute: (...args: unknown[]) => Promise<unknown> }
  return await tool.execute('call-1', { path }, undefined, undefined, undefined) as { content: Array<{ text: string }>; details: { image: { localPath: string; relativePath: string; filename: string; mediaType: string } } }
}

test('Core 本地图片输出把授权图片复制到会话存储根', async () => {
  const { root, context } = fixture()
  try {
    const result = await execute(context(), 'chart.png')
    expect(result.details.image.mediaType).toBe('image/png')
    expect(result.details.image.relativePath).toMatch(/^\.context\/agent-output-images\/[0-9a-f-]+\.png$/)
    expect(existsSync(result.details.image.localPath)).toBe(true)
    expect(result.content[0]!.text).toContain('图片已加入当前轮上下文')

    // 用户显式授权的附加目录同样可读。
    const fromShared = await execute(context(), join(root, 'shared', 'photo.png'))
    expect(fromShared.details.image.filename).toBe('photo.png')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Core 本地图片输出拒绝越界路径与非图片内容', async () => {
  const { root, context } = fixture()
  try {
    const outside = join(root, 'outside.png')
    writeFileSync(outside, png)
    await expect(execute(context(), outside)).rejects.toThrow('不在当前会话或用户已授权目录内')
    await expect(execute(context(), 'notes.txt')).rejects.toThrow('不支持的图片格式')
    await expect(execute(context(), '../escape.png')).rejects.toThrow('图片文件不存在或无法访问')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('图片工具按预设禁用项移除', async () => {
  const { root, context } = fixture()
  try {
    expect(await loadCorePiImageOutputTools(context({ disabledTools: ['send_local_image'] }))).toEqual([])
    expect(await loadCorePiImageOutputTools(context({ disabledTools: ['mcp__agent-image-output__send_local_image'] }))).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
