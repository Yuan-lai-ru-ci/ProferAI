import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initialTheme, readTuiPreferences, writeTuiPreferences } from './preferences'

const dir = () => mkdtempSync(join(tmpdir(), 'tui-prefs-'))

test('TUI 偏好写读闭环，未知主题与坏 JSON 不生效也不抛错', () => {
  const root = dir()
  writeTuiPreferences(root, { theme: 'light', showTools: true })
  expect(readTuiPreferences(root)).toEqual({ theme: 'light', showTools: true })
  writeFileSync(join(root, 'tui-prefs.json'), '{bad json')
  expect(readTuiPreferences(root)).toEqual({})
  writeFileSync(join(root, 'tui-prefs.json'), JSON.stringify({ theme: 'no-such', showThinking: 'yes' }))
  expect(readTuiPreferences(root)).toEqual({})
  expect(readTuiPreferences(join(root, 'missing-dir'))).toEqual({})
})

test('初始主题：TUI 偏好压过桌面 settings.json，桌面 dark/special 归深色', () => {
  const root = dir()
  expect(initialTheme(root)).toBeUndefined()
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ themeMode: 'dark' }))
  expect(initialTheme(root)).toBe('dark')
  writeTuiPreferences(root, { theme: 'light' })
  expect(initialTheme(root)).toBe('light')
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ themeMode: 'special' }))
  writeTuiPreferences(root, {})
  expect(initialTheme(root)).toBe('dark')
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ themeMode: 'system' }))
  expect(initialTheme(root)).toBe('light')
})
