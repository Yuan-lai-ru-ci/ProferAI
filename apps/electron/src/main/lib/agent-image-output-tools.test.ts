import { describe, expect, test } from 'bun:test'
import { formatAgentImageOutputToolResult } from './agent-image-output-tools'

describe('Agent local image output tool', () => {
  test('Pi exposes send_local_image without a marker protocol', async () => {
    const { buildPiAgentImageOutputTools } = await import('./adapters/pi-builtin-tools')
    const captured = buildPiAgentImageOutputTools(await import('@earendil-works/pi-coding-agent'), {
      sessionId: 'fixture', channelId: 'fixture', workspaceSlug: 'test',
      agentCwd: 'C:/safe/session',
      allowedRoots: ['C:/safe/attached'],
    })

    expect(captured).toHaveLength(1)
    expect(captured[0]).toMatchObject({ name: 'send_local_image' })
    expect(captured[0]!.description).not.toContain('IMAGE_ATTACHMENT')
  })

  test('Given a safe image result When formatting tool output Then it returns a structured image without exposing an internal marker', () => {
    const formatted = formatAgentImageOutputToolResult({
      image: { localPath: 'C:/safe/image.png', relativePath: '.context/agent-output-images/image.png', absolutePath: 'C:/safe/image.png', filename: 'image.png', mediaType: 'image/png' },
    })

    expect(formatted.content[0]!.text).not.toContain('IMAGE_ATTACHMENT')
    expect(formatted.content[0]!.text).toContain('.context/agent-output-images/image.png')
    expect(formatted.details).toMatchObject({ image: { filename: 'image.png', mediaType: 'image/png' } })
  })
})
