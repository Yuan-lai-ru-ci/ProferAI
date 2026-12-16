import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const readConfig = (name: string) => Bun.YAML.parse(readFileSync(resolve(root, name), 'utf8'))

test('两种发行版共享日出 DMG，原生拖放图标对齐背景箭头', () => {
  const { dmg } = readConfig('electron-builder.yml') as {
    dmg: { background: string; window: { width: number; height: number }; iconSize: number; contents: unknown[] }
  }
  const variant = readConfig('electron-builder.commercial.yml')
  expect(variant).toMatchObject({ extends: './electron-builder.yml' })
  expect(variant).not.toHaveProperty('dmg')
  expect(dmg.contents).toEqual([
    { x: 165, y: 290 },
    { x: 475, y: 290, type: 'link', path: '/Applications' },
  ])
  expect(dmg.iconSize).toBe(88)
  expect(dmg.window).toMatchObject({ width: 640, height: 420 })
  // dmg-builder 自动查找同名 @2x PNG 并用 tiffutil 合成 Retina 背景。
  for (const scale of [1, 2]) {
    const file = scale === 1 ? dmg.background : dmg.background.replace(/\.png$/, '@2x.png')
    const png = readFileSync(resolve(root, file))
    expect(png.toString('ascii', 1, 4)).toBe('PNG')
    expect(png.readUInt32BE(16)).toBe(dmg.window.width * scale)
    expect(png.readUInt32BE(20)).toBe(dmg.window.height * scale)
  }
})
