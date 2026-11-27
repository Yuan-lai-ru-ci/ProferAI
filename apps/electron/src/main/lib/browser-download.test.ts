import { expect, test } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSingleUseLinkSave, suggestedBrowserDownloadName, type LinkSaveOptions } from './browser-download'

async function fixture(run: (path: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'profer-download-test-'))
  try { await run(join(root, 'saved.txt')) } finally { await rm(root, { recursive: true, force: true }) }
}

function options(path: string): LinkSaveOptions {
  return {
    url: 'https://example.com/report.txt',
    pageUrl: 'https://example.com/page',
    isCurrent: () => true,
    isAlive: () => true,
    signal: new AbortController().signal,
    validate: async () => undefined,
    choosePath: async () => path,
    fetch: async () => new Response('download fixture'),
    start: () => undefined,
  }
}

test('suggested names cannot specify paths or use confusing controls/reserved Windows names', () => {
  expect(suggestedBrowserDownloadName('https://example.com/a', '../../nested\\a\u202etxt')).toBe('atxt')
  expect(suggestedBrowserDownloadName('https://example.com/a', 'NUL.txt')).toBe('download')
  expect(suggestedBrowserDownloadName('https://example.com/a%2fb.txt?q=secret')).toBe('b.txt')
})

test('cancellation opens no request and creates no file; the same decision cannot be reused', async () => {
  await fixture(async path => {
    let prompts = 0
    const save = createSingleUseLinkSave({ ...options(path),
      choosePath: async () => { prompts++; return null },
      fetch: async () => { throw Error('must not fetch') },
    })
    expect(await save()).toEqual({ status: 'cancelled' })
    expect(await save()).toBeNull()
    expect(prompts).toBe(1)
    await expect(readFile(path)).rejects.toThrow()
  })
})

test('an expired or changed page cannot initiate a download or use a previously displayed save dialog', async () => {
  await fixture(async path => {
    const make = (initial: boolean) => {
      let current = initial
      return createSingleUseLinkSave({ ...options(path), isCurrent: () => current,
        choosePath: async () => { current = false; return path },
        start: () => { throw Error('must not start') },
      })
    }
    expect(await make(false)()).toBeNull()
    expect(await make(true)()).toEqual({ status: 'cancelled' })
    await expect(readFile(path)).rejects.toThrow()
  })
})

test('a native confirmation saves one local fixture response, disables redirects, and leaves the chosen file only', async () => {
  await fixture(async path => {
    let requests = 0
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { requests++; return new Response('fixture ✓') } })
    try {
      const url = new URL('/file.txt', server.url).href
      const save = createSingleUseLinkSave({ ...options(path), url, pageUrl: server.url.href,
        fetch: (target, init) => {
          expect(target).toBe(url)
          expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'include' })
          return fetch(target, init)
        },
      })
      const [result, replay] = await Promise.all([save(), save()])
      expect(result).toEqual({ status: 'saved', path })
      expect(replay).toBeNull()
      expect(requests).toBe(1)
      expect(await readFile(path, 'utf8')).toBe('fixture ✓')
      expect(await readdir(join(path, '..'))).toEqual(['saved.txt'])
    } finally { server.stop(true) }
  })
})

test('a failed or aborted stream never publishes a partial file or replaces existing content', async () => {
  await fixture(async path => {
    await writeFile(path, 'previous')
    const close = new AbortController()
    const save = createSingleUseLinkSave({ ...options(path), signal: close.signal,
      fetch: async () => new Response(new ReadableStream({ pull(controller) {
        controller.enqueue(new TextEncoder().encode('partial'))
        close.abort()
      } })),
    })
    expect(await save()).toEqual({ status: 'cancelled' })
    expect(await readFile(path, 'utf8')).toBe('previous')
    expect(await readdir(join(path, '..'))).toEqual(['saved.txt'])
  })
})


test('a cross-origin redirect makes no second request and writes no destination', async () => {
  await fixture(async path => {
    let followed = 0
    const other = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { followed++; return new Response('must not reach') } })
    const source = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { return Response.redirect(other.url.href) } })
    try {
      const save = createSingleUseLinkSave({ ...options(path), url: source.url.href,
        fetch: (target, init) => { expect(init.credentials).toBe('omit'); return fetch(target, init) },
      })
      expect(await save()).toEqual({ status: 'failed', reason: 'request' })
      expect(followed).toBe(0)
      expect(await readdir(join(path, '..'))).toEqual([])
    } finally { source.stop(true); other.stop(true) }
  })
})

test('a target denied by network policy never makes a request or creates a destination', async () => {
  await fixture(async path => {
    const save = createSingleUseLinkSave({ ...options(path), validate: async () => { throw Error('policy') },
      fetch: async () => { throw Error('must not fetch') },
    })
    expect(await save()).toEqual({ status: 'failed', reason: 'policy' })
    expect(await readdir(join(path, '..'))).toEqual([])
  })
})
