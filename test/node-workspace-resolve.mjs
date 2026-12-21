// 工作区源码沿用 bundler 的无扩展名导入；只补全本地模块，不替换包或 Node 内建模块。
import { registerHooks } from 'node:module'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
registerHooks({ load(url, context, next) {
  if (url.startsWith('file:') && /\.m?ts$/.test(url)) {
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } })
    return { format: 'module', source: (url.endsWith('/apps/core/src/runtime.ts') ? `import { createRequire as createTestRequire } from 'node:module'; const require = createTestRequire(import.meta.url);\n` : '') + outputText, shortCircuit: true }
  }
  return next(url, context)
}, resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (!specifier.startsWith('.') || !['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT'].includes(error.code)) throw error
    for (const suffix of ['.ts', '/index.ts']) {
      try { return next(specifier + suffix, context) } catch {}
    }
    throw error
  }
} })
