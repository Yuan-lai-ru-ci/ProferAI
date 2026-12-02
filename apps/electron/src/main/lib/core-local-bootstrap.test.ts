import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireCoreExecutionLock } from '@profer/session-store/execution-lock'

test('启动编排不再拉起本机 Core；桌面在加载业务模块前持有同根执行锁', () => {
  const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const bootstrap = readFileSync(new URL('./core-local-bootstrap.ts', import.meta.url), 'utf8')
  expect(index).not.toContain('LocalCoreLifecycle')
  expect(index).not.toContain('startLocalCore')
  expect(index).not.toContain('core-lifecycle')
  expect(bootstrap).toContain('acquireCoreExecutionLock(getConfigDir())')
  expect(bootstrap).toContain("app.on('will-quit', release)")
})

const bootstrap = join(import.meta.dir, 'core-local-bootstrap.ts')
function source(root: string, single = true): string {
  return `import {mock} from 'bun:test';
process.env.PROFER_CONFIG_DIR=${JSON.stringify(root)};
mock.module('electron',()=>({app:{isPackaged:false,setName(){},setPath(){},getPath(){return '/isolated/userdata'},requestSingleInstanceLock(){return ${single}},exit(code){process.exit(code)},on(event,callback){if(event==='will-quit')process.on('exit',callback)}}}));
await import(${JSON.stringify(bootstrap)});
console.log('booted');
process.stdin.on('data',()=>process.exit(0));setInterval(()=>{},1000);`
}
test('桌面启动持有同根执行锁；重复实例立即退出；退出后释放', async () => {
  const root = mkdtempSync(join(tmpdir(), 'core-bootstrap-'))
  const child = Bun.spawn([process.execPath, '-e', source(root)], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  try {
    const reader = child.stdout.getReader()
    const first = await reader.read(); reader.releaseLock()
    expect(new TextDecoder().decode(first.value)).toContain('booted')
    expect(() => acquireCoreExecutionLock(root)).toThrow()
    const duplicate = Bun.spawn([process.execPath, '-e', source(root, false)], { stdout: 'ignore', stderr: 'ignore' })
    expect(await duplicate.exited).toBe(0)
    child.stdin.write('quit'); child.stdin.flush()
    expect(await child.exited).toBe(0)
    const release = acquireCoreExecutionLock(root)
    release()
  } finally {
    if (child.exitCode === null) { child.kill('SIGKILL'); await child.exited }
    rmSync(root, { recursive: true, force: true })
  }
}, 15000)

test('独立 Core 持有同根执行锁时桌面拒绝启动', async () => {
  const root = mkdtempSync(join(tmpdir(), 'locked-bootstrap-'))
  const release = acquireCoreExecutionLock(root)
  try {
    const child = Bun.spawn([process.execPath, '-e', source(root)], { stdout: 'pipe', stderr: 'pipe' })
    expect(await child.exited).not.toBe(0)
    expect(await new Response(child.stdout).text()).not.toContain('booted')
    expect(() => acquireCoreExecutionLock(root)).toThrow()
  } finally {
    release()
    rmSync(root, { recursive: true, force: true })
  }
}, 15000)
