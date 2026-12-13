import * as React from 'react'
import { Skeleton, SkeletonGroup } from '@profer/ui'

/** 列表首次读取时预留名称、说明和操作位。 */
export function SettingsLoadingRows({ label, rows = 2 }: {
  label: string
  rows?: number
}): React.ReactElement {
  return (
    <SkeletonGroup label={label} className="w-full divide-y divide-surface-border/50">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex items-center gap-4 px-4 py-4">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton width="38%" height={14} />
            <Skeleton width="68%" height={11} />
          </div>
          <Skeleton width="4rem" height="1.75rem" />
        </div>
      ))}
    </SkeletonGroup>
  )
}
