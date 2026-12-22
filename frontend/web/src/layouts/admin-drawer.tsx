/**
 * 管理端「右侧抽屉插槽」。
 *
 * 问答页的抽屉是 `.app` 的第三个 flex 子节点（sidebar | chat-area | drawer）——
 * **推拉式**：展开时把对话区挤窄，而不是盖住它。管理端复用同一套观感：
 * 抽屉也必须是 `<main>` 的 flex 兄弟节点。
 *
 * 但抽屉的开关状态活在具体页面（文档管理）里，所以由 `AdminLayout` 提供这个插槽，
 * 页面用 `useAdminDrawerSlot()` 把自己的抽屉节点放进来（`null` 即收起）。
 * 不放抽屉的页面完全不受影响。
 */
import { createContext, useContext } from 'react'
import type { ReactNode } from 'react'

type SetDrawer = (node: ReactNode) => void

export const AdminDrawerSlotContext = createContext<SetDrawer | null>(null)

/** 把抽屉节点交给 AdminLayout 渲染在右侧；不在管理端布局内时返回 null（静默降级）。 */
export function useAdminDrawerSlot(): SetDrawer | null {
  return useContext(AdminDrawerSlotContext)
}
