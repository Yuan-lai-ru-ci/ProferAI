import * as React from 'react'
import { Loader2 } from 'lucide-react'
import proferLogo from '@/assets/models/profer.png'

export function UpdatePreparation(): React.ReactElement {
  const windows = window.electronAPI.getPlatformInfo().platform === 'win32'
  return (
    <span role="status" className="inline-flex items-center gap-2 text-sm text-foreground">
      <img src={proferLogo} alt="" className="size-7 shrink-0" />
      <span>
        正在准备更新
        <span className="block text-xs text-muted-foreground">
          {windows ? '等待安装程序接管' : '准备完成后将自动重启'}
        </span>
      </span>
      <Loader2 aria-hidden="true" className="size-4 shrink-0 motion-safe:animate-spin text-muted-foreground" />
    </span>
  )
}
