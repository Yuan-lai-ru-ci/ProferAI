import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildProgrammaticCli } from './build-programmatic'

if (process.platform !== 'win32' && process.platform !== 'darwin' && process.platform !== 'linux') {
  throw new Error(`cli:install 暂不支持平台: ${process.platform}`)
}
const out = mkdtempSync(join(tmpdir(), 'profer-cli-build-'))
try {
  await buildProgrammaticCli({ out })
  const installer = process.platform === 'win32'
    ? Bun.spawn(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(out, 'install.ps1')], { stdout: 'inherit', stderr: 'inherit' })
    : Bun.spawn(['/bin/sh', join(out, 'install.sh')], { stdout: 'inherit', stderr: 'inherit' })
  process.exitCode = await installer.exited
} finally {
  rmSync(out, { recursive: true, force: true })
}
