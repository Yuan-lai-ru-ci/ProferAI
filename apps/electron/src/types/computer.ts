/**
 * 桌面操作（computer use）的进程间类型。
 *
 * 状态只读：辅助功能与屏幕录制直接读系统授权，驱动可用性由主进程控制器判断。
 * 配置本身落在应用设置中：可指定驱动位置，也可恢复自动查找；预设仍可进一步限制 `computer` 组。
 */

export const COMPUTER_IPC_CHANNELS = {
  STATUS: 'computer:status',
  OPEN_SETTINGS: 'computer:open-settings',
  DISCONNECT: 'computer:disconnect',
  TEST: 'computer:test',
  SELECT_DRIVER: 'computer:select-driver',
  RESET_DRIVER: 'computer:reset-driver',
  RESET_SETUP: 'computer:reset-setup',
} as const

export type ComputerPermissionKind = 'accessibility' | 'screen-recording'

export interface ComputerStatus {
  platform: 'darwin' | 'win32' | 'other'
  /** 当前平台具备桌面操作实现。 */
  platformSupported: boolean
  /** 该平台需要用户单独授予系统权限；Windows/Linux 为 false。 */
  permissionsRequired: boolean
  /** 宿主能找到并启动驱动。 */
  driverAvailable: boolean
  /** 实际使用的驱动可执行文件路径；未找到时为 undefined。 */
  driverPath?: string
  /** 驱动路径来源。 */
  driverPathSource?: 'configured' | 'auto'
  /** 驱动不可用的原因；可用时为 undefined。 */
  driverReason?: string
  /** 辅助功能授权（控制鼠标键盘）。 */
  accessibility: boolean
  /** 屏幕录制授权（读取窗口与屏幕）。 */
  screenRecording: boolean
  /** 驱动运行时是否已启动（懒启动，首次调用才拉起）。 */
  runtimeConnected: boolean
}

/** 设置页「测试连接」的结果：真实拉起驱动读一次应用列表。 */
export interface ComputerTestResult {
  ok: boolean
  message: string
}

export interface ComputerDriverSelectionResult {
  cancelled: boolean
  status: ComputerStatus
}

export interface ComputerSetupResetResult {
  status: ComputerStatus
  clearedDriverPath: boolean
}
