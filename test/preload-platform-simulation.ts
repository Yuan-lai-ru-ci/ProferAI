/**
 * 跨平台模拟（仅测试）：
 * 通过 PROFER_TEST_PLATFORM=win32|linux|darwin 把 process.platform 覆写成目标平台，
 * 用来在单一宿主机上跑平台分支（如 Windows 下跳过 0600 权限断言）。
 *
 * 注意：这只模拟 JS 分支，不改变底层 OS 调用；真实平台行为仍需在对应系统上跑测试。
 * macOS 上模拟 win32 时建议同时设 TMPDIR=/private/tmp：Core 的资源软链策略只在
 * platform==='darwin' 时放行 /var，否则 /var/folders 会被误判成软链而拒绝。
 */
const simulated = process.env.PROFER_TEST_PLATFORM?.trim()
if (simulated === 'win32' || simulated === 'linux' || simulated === 'darwin') {
  Object.defineProperty(process, 'platform', { value: simulated, configurable: true })
  process.env.PROFER_SIMULATED_PLATFORM = simulated
  console.info(`[test] process.platform 模拟为 ${simulated}`)
}
