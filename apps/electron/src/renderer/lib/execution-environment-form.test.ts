import { expect, test } from 'bun:test'
import { ENVIRONMENT_KIND_LABELS, formatEnvVars, formatFolders, parseEnvVarsText, parseFoldersText } from './execution-environment-form'

test('环境变量文本解析：注释/空行跳过、KV 往返', () => {
  const vars = parseEnvVarsText('# comment\n\nPATH=/opt/bin\nNODE_ENV = production \n')
  expect(vars).toEqual({ PATH: '/opt/bin', NODE_ENV: 'production' })
  expect(parseEnvVarsText(formatEnvVars({ A: '1', B: 'x=y' }))).toEqual({ A: '1', B: 'x=y' })
})

test('环境变量非法行给出定位', () => {
  expect(() => parseEnvVarsText('GOOD=1\nBADLINE')).toThrow('第 2 行')
  expect(() => parseEnvVarsText('1BAD=x')).toThrow('变量名无效')
})

test('文件夹行解析去重与格式化', () => {
  expect(parseFoldersText(' /a \n/b\n/a\n\n')).toEqual(['/a', '/b'])
  expect(formatFolders(['/a', '/b'])).toBe('/a\n/b')
})

test('类型标签只暴露用户语言', () => {
  expect(ENVIRONMENT_KIND_LABELS).toEqual({ local: '这台电脑', paired: '已配对内核', ssh: 'SSH 主机' })
})