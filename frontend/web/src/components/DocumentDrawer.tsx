/**
 * 原文抽屉 —— 两处共用：
 * ① 问答页引用回跳（citation 模式，§4.2.2.2）：四级定位 + 坐标高亮；
 * ② 管理端「文档管理」点击文档名看原文（preview 模式）：整份原件预览，不定位、不高亮。
 *
 * ```
 * citation 模式：
 * ① 取 jump_target.document_id → GET /api/documents/{id}/file，打开抽屉
 * ② 跳到 jump_target.page
 * ③ L1 用 jump_target.boxes 直接按坐标高亮        ← 主路径
 *    bbox 缺失/越界 ↓
 *    L2 用 citation.snippet 在该页文本层检索匹配
 *    匹配失败 ↓
 *    L3 用 citation.chapter 匹配章节标题
 *    仍失败 ↓
 *    L4 只跳到该页，不高亮，提示「未能精确定位」
 * ```
 *
 * ⚠️ **四级都要实现**（§4.2.2.4）：L4 是常态兜底，不能假设前三级一定成功 ——
 *    非 PDF / 扫描件 / 旧索引的 `boxes` 都是空数组。
 *
 * ⚠️ **偏移不做高亮**：规范化文本的偏移**无法直接**映射到阅读器坐标
 *    （清洗会删页眉页脚，两者坐标系对不上）。所以「坐标优先、文本兜底」。
 *
 * ⚠️ 渲染**直接用 pdf.js**，不再用 `react-pdf-highlighter`。
 *    原先那套（`PdfHighlighter` + `PdfLoader`）实测有一串治不好的毛病：
 *      · pdf.js 的 `PDFViewer.setDocument()` 只在**容器里已经有文档**时才
 *        `_resetView()` 清空容器，而库每次都在全新 viewer 上调它 —— 容器从来不清，
 *        StrictMode 把挂载跑两遍就**每页渲染两遍**（实测 20 页 → 40 个 `.page`）；
 *      · 库又给每一页各建一个 `createRoot` 画高亮层，和 React 的挂载/卸载交错，
 *        实测持续报「同一容器二次 createRoot」「render 期间同步卸载 root」，
 *        而它**不弹到界面上** —— 症状是整份文本层缺失、页面只画出一页、其余空白，
 *        且时好时坏（撞不撞上取决于 StrictMode 的时序）。
 *    用最小探针（只用 pdf.js，不经过库、不经过 React）验证过：取文件、载入、
 *    渲染到 canvas、取文本层、坐标映射**全部正常**。所以问题在库的 React 集成层，
 *    而这里要的只是「显示引用的那一页 + 叠高亮框」—— 一个完整翻页阅读器是杀鸡用牛刀。
 *
 *    顺带的好处：不再需要挂载前清容器、不再需要和 StrictMode 抢 DOM，
 *    整个「容器生命周期」问题类别直接消失。
 *
 * ⚠️ **文本层是独立叠层**：只画 canvas 的话页面是一张位图，文字无法选中/复制。
 *    所以每页在 canvas 之上再叠一个 `.textLayer`（pdf.js 的 `TextLayer`）——
 *    透明文字按原位摆放，可拖选、Ctrl+C、右键复制（选中后不再弹出浮动按钮）。
 *    canvas 与文本层必须用**同一个 viewport**（同一 scale），否则选中的字和看到的字会错位。
 *    文本层还带一层「选区钳制」占位（见下方 `EndGuard` 注释），否则拖选会跳行。
 *
 * ⚠️ **扫描件 PDF 回退（OCR 文本）**：整份 PDF 没有内嵌文字层（每页都是图片）时，
 *    pdf.js 的文本层里一个 `span` 都没有 —— 预览里**选不中任何字**（不是样式问题，
 *    是数据里就没有文字）。入库时这类页已由 MinerU OCR，识别结果写进了
 *    `normalized_text_path`；这里在 pdf 载入后探测「有没有文字层」，没有就取规范化文本，
 *    用 `.doc-text` 文本视图呈现（可选中 / Ctrl+C / 字号随缩放）：
 *      · preview 模式默认直接显示 OCR 文本（点开就为了读字与复制），可切回「原件图像」；
 *      · citation 模式默认仍看原页（保留 L1~L4 定位），可切到 OCR 文本并按
 *        `jump_target.char_start/char_end` 高亮引用片段（扫描件没有 bbox，L4 兜底时尤其有用）。
 *    正常 PDF（有文字层）完全不受影响。
 *
 * ⚠️ 推拉式：抽屉是 **flex 兄弟节点**，不是 `position: fixed` 浮层 ——
 *    展开时把左侧内容（问答区 / 管理端页面）**挤窄**而不是盖住。
 *    管理端把抽屉渲染在 `AdminLayout` 的插槽里（同样是 flex 兄弟节点）。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as pdfjs from 'pdfjs-dist'
import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { FileText, Minus, Plus, X } from 'lucide-react'
import { request, requestBlob, requestBlobWithName } from '../api/client'
import { filenameFrom, saveBlob } from '../lib/download'
import type { Box, Citation } from '../api/types'

// ⚠️ 默认 worker 是 CDN 地址，取不到时会**静默退回主线程假 worker** —— 必须显式指本地
pdfjs.GlobalWorkerOptions.workerSrc = workerSrc

/** 抽屉宽度（px）与钳制范围 —— 拖拽分栏用，存 localStorage 记住用户选择。 */
const MIN_WIDTH = 360
/** 左侧内容区至少留这么多，别让用户把内容区拖没了（问答页的对话区） */
const DEFAULT_RESERVED_WIDTH = 420
const WIDTH_KEY = 'campus-rag-drawer-width'

/** 缩放范围与步长（按钮 / Ctrl+滚轮共用）。 */
const ZOOM_MIN = 0.5
const ZOOM_MAX = 3
const ZOOM_STEP = 0.25

function clampZoom(value: number): number {
  const stepped = Math.round(value * 100) / 100
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, stepped))
}

/** 钳到 [MIN_WIDTH, 窗口宽 − 左侧内容保底] —— 拖拽、读存档、窗口变化都走这一个口子。 */
function clampWidth(px: number, reservedWidth: number): number {
  const max = Math.max(MIN_WIDTH, Math.round(window.innerWidth - reservedWidth))
  return Math.min(max, Math.max(MIN_WIDTH, Math.round(px)))
}

function readSavedWidth(reservedWidth: number): number {
  // ⚠️ 包 try：隐私模式 / 禁用存储时 localStorage 会直接抛
  try {
    const raw = Number(localStorage.getItem(WIDTH_KEY))
    if (Number.isFinite(raw) && raw > 0) return clampWidth(raw, reservedWidth)
  } catch { /* 取不到就用默认 */ }
  return clampWidth(Math.min(720, window.innerWidth * 0.46), reservedWidth)
}

function saveWidth(px: number): void {
  try { localStorage.setItem(WIDTH_KEY, String(px)) } catch { /* 存不了就存不了 */ }
}

type Level = 'L1' | 'L2' | 'L3' | 'L4'

interface Located {
  level: Level
  page: number
  note: string
  /** PDF 用户空间坐标（左下角原点） */
  rects: Array<{ x1: number; y1: number; x2: number; y2: number }>
}

/** 相对页面尺寸的比例框（0-1）—— 用比例而不是像素，缩放时不必重算 */
interface Ratio extends Record<string, number> {
  left: number; top: number; width: number; height: number
}

/** 管理端「文档管理」预览原件所需的最小信息（来自文档列表项）。 */
export interface DocumentPreview {
  id: string
  title: string
  /** 后端的小写后缀：pdf / docx / pptx / md / txt */
  fileType: string
  filename?: string
}

type DrawerMode =
  | { citation: Citation; preview?: undefined }
  | { preview: DocumentPreview; citation?: undefined }

export type DrawerProps = DrawerMode & {
  /** admin 提权时带上（非 admin 传了会被后端按未传处理）；对 preview 模式不生效（走管理端接口） */
  includeRestricted?: boolean
  /** 抽屉展开时左侧内容区至少保留的宽度（px）—— 管理端侧栏更宽，需要多留一点 */
  reservedWidth?: number
  onClose: () => void
}

/** 预览类型：PDF 走 pdf.js；纯文本直接显示并随缩放字号；其余格式回退到下载。 */
type PreviewKind = 'pdf' | 'text' | 'unsupported'

function kindOfPreview(preview: DocumentPreview): PreviewKind {
  const type = (preview.fileType || '').toLowerCase()
  if (!type || type === 'pdf') return 'pdf'
  if (type === 'txt' || type === 'md') return 'text'
  return 'unsupported'
}

const TYPE_LABEL: Record<string, string> = {
  pdf: 'PDF', docx: 'DOCX', pptx: 'PPTX', md: 'Markdown', txt: 'TXT',
}

const EMPTY_RECTS: Located['rects'] = []

/**
 * 把当前选区里的文字按**视觉阅读顺序**拼出来。
 *
 * ⚠️ 为什么不能直接用 `selection.toString()`：PDF 的文本流顺序与视觉顺序经常不一致
 *    （实测库里的文件：有的逐字倒着写、有的把落款日期放在最前面）。
 *    浏览器的选区文本按 DOM 顺序取，直接复制会得到「）布发开公件此（」这种倒序句子。
 *    这里把与选区相交的 `.textLayer span` 按「页 → 行（top）→ 列（left）」重排，
 *    行内直接拼接、换行补 `\n` —— 浮钮复制与 Ctrl+C 共用这一份。
 *
 * 选区不在 PDF 文本层里（例如纯文本预览的 `<pre>`）时原样返回 `range.toString()`。
 */
function collectSelectedText(range: Range, body: HTMLElement): { text: string; fromPdf: boolean } {
  const spans = body.querySelectorAll<HTMLElement>('.textLayer span')
  const pieces: Array<{ text: string; left: number; top: number; height: number; page: number }> = []
  for (const span of spans) {
    if (!span.textContent || !range.intersectsNode(span)) continue
    const spanRange = document.createRange()
    spanRange.selectNodeContents(span)
    const sub = range.cloneRange()
    // 只取选区与这个 span 的交集（选区可能从某个 span 中间开始 / 结束）
    if (sub.compareBoundaryPoints(Range.START_TO_START, spanRange) < 0) {
      sub.setStart(spanRange.startContainer, spanRange.startOffset)
    }
    if (sub.compareBoundaryPoints(Range.END_TO_END, spanRange) > 0) {
      sub.setEnd(spanRange.endContainer, spanRange.endOffset)
    }
    const text = sub.toString()
    if (!text) continue
    const rect = sub.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) continue // 不可见的 span（空白项）
    const pageEl = span.closest('.pdf-page') as HTMLElement | null
    pieces.push({
      text, left: rect.left, top: rect.top, height: rect.height,
      page: Number(pageEl?.dataset.page ?? 0),
    })
  }
  if (pieces.length === 0) return { text: range.toString(), fromPdf: false }

  pieces.sort((a, b) => (a.page !== b.page ? a.page - b.page : a.top - b.top))
  const lines: string[] = []
  let line: typeof pieces = []
  let linePage = -1
  let lineTop = 0
  let lineHeight = 0
  const flush = () => {
    if (line.length === 0) return
    line.sort((a, b) => a.left - b.left)
    lines.push(line.map((p) => p.text).join(''))
    line = []
  }
  for (const piece of pieces) {
    // 同一行：中心高度差小于半个字高（中文标点 / 数字的 top 常差一两像素）
    const h = Math.min(piece.height || lineHeight || 12, lineHeight || piece.height || 12)
    const sameLine = piece.page === linePage
      && Math.abs((piece.top + piece.height / 2) - (lineTop + lineHeight / 2)) < Math.max(4, h * 0.5)
    if (!sameLine) {
      flush()
      linePage = piece.page
      lineTop = piece.top
      lineHeight = piece.height
    }
    line.push(piece)
  }
  flush()
  return { text: lines.join('\n'), fromPdf: true }
}

export function DocumentDrawer({
  citation,
  preview,
  includeRestricted = false,
  reservedWidth = DEFAULT_RESERVED_WIDTH,
  onClose,
}: DrawerProps) {
  const target = citation?.jump_target
  const documentId = preview ? preview.id : (target?.document_id ?? '')
  const kind: PreviewKind = preview ? kindOfPreview(preview) : 'pdf'
  const isPreview = !!preview
  // 预览模式走管理端原件接口（管理员可看停用 / 未生效 / 受限文档，见 backend admin.py）
  const fileUrl = preview
    ? `/admin/documents/${documentId}/file`
    : `/documents/${documentId}/file${includeRestricted ? '?include_restricted=true' : ''}`
  // 扫描件回退用：规范化文本（含 MinerU OCR）。与原件同一套口径 —— 预览走管理端
  // 专属接口（不套 ACL，停用 / 未生效也能读），引用走用户端接口（走 ACL + 提权参数）。
  const ocrTextUrl = preview
    ? `/admin/documents/${documentId}/text`
    : `/documents/${documentId}/text${includeRestricted ? '?include_restricted=true' : ''}`
  const title = preview ? preview.title : (citation?.document_name ?? '')

  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [text, setText] = useState<string | null>(null)
  // 扫描件（无内嵌文字层）的 OCR 文本视图状态
  const [textless, setTextless] = useState(false)
  const [ocrText, setOcrText] = useState<string | null>(null)
  const [pdfView, setPdfView] = useState<'pages' | 'text'>('pages')
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [located, setLocated] = useState<Located | null>(null)
  const [totalPages, setTotalPages] = useState(0)
  const [currentPage, setCurrentPage] = useState(1)
  const [zoom, setZoom] = useState(1)
  const [reloadKey, setReloadKey] = useState(0)
  const [downloading, setDownloading] = useState(false)
  // 拖拽分栏
  const [width, setWidth] = useState(() => readSavedWidth(reservedWidth))
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const drawerRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let cancelled = false
    let loaded: PDFDocumentProxy | null = null
    setPdf(null)
    setText(null)
    setTextless(false)
    setOcrText(null)
    setPdfView('pages')
    setError(null)
    setActionError(null)
    setLocated(null)
    setTotalPages(0)
    setCurrentPage(1)
    setZoom(1)

    // 不支持的格式不发请求 —— 没有可渲染的东西，直接给下载入口
    if (kind === 'unsupported') return

    void (async () => {
      try {
        const blob = await requestBlob(fileUrl)
        if (cancelled) return
        if (kind === 'text') {
          const content = await blob.text()
          if (!cancelled) setText(content)
          return
        }
        // 用 arrayBuffer 而不是 blob URL：这里自己管生命周期，不需要 revoke 那套
        const doc = await pdfjs.getDocument({ data: await blob.arrayBuffer() }).promise
        if (cancelled) { void doc.destroy(); return }
        loaded = doc
        // ⚠️ 扫描件探测必须在 setPdf 之前做：探测出「无文字层」要先决定默认视图
        //    （预览默认切 OCR 文本），否则会先闪一帧只有画布、选不中字的页面。
        //    正常 PDF 第 1 页就命中文字，几乎无感。
        if (!(await pdfHasEmbeddedText(doc))) {
          if (cancelled) return
          setTextless(true)
          try {
            const data = await request<{ text?: string }>(ocrTextUrl)
            if (cancelled) return
            if (typeof data.text === 'string' && data.text.trim()) {
              setOcrText(data.text)
              // 预览模式默认展示 OCR 文本（点开就是为读字 / 复制）；引用模式仍从原页开始
              if (isPreview) setPdfView('text')
            }
          } catch {
            /* 没有规范化文本（如入库没跑完）：仍可看原件图像，只是不可选 */
          }
          if (cancelled) return
        }
        setPdf(doc)
        setTotalPages(doc.numPages)
      } catch (e) {
        if (!cancelled) setError((e as Error).message || '原文打开失败')
      }
    })()

    return () => {
      cancelled = true
      void loaded?.destroy()
    }
  }, [fileUrl, kind, reloadKey, ocrTextUrl, isPreview])

  // 定位（四级）—— citation 模式下 pdf 就绪后跑一次
  useEffect(() => {
    if (!pdf || !citation) return
    let cancelled = false
    setLocated(null)
    void (async () => {
      const result = await locate(pdf, citation)
      if (!cancelled) setLocated(result)
    })()
    return () => { cancelled = true }
  }, [pdf, citation])

  // Esc 关闭（§4.2.2.1）
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // Ctrl/⌘ + 滚轮缩放（与浏览器自己的缩放区分开）
  useEffect(() => {
    const el = bodyRef.current
    if (!el || kind === 'unsupported') return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const delta = event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP
      setZoom((z) => clampZoom(z + delta))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [kind])

  // ---- 复制：Ctrl+C / 右键复制时按视觉阅读顺序重排 --------------------------
  //
  // 不少 PDF 的文本流顺序与视觉顺序相反（逐字倒着写 / 把落款放最前），
  // 浏览器原生复制按 DOM 顺序取，会得到倒序句子。这里拦截 copy 事件，
  // 把选中的文本层 span 按「页 → 行 → 列」重排后再写进剪贴板。
  useEffect(() => {
    const drawer = drawerRef.current
    if (!drawer) return
    const onCopy = (event: ClipboardEvent) => {
      const body = bodyRef.current
      const sel = window.getSelection()
      if (!body || !sel || sel.isCollapsed || sel.rangeCount === 0) return
      const range = sel.getRangeAt(0)
      const ancestor = range.commonAncestorContainer
      const node = ancestor.nodeType === Node.ELEMENT_NODE
        ? (ancestor as Element)
        : ancestor.parentElement
      if (!node || !body.contains(node)) return
      const picked = collectSelectedText(range, body)
      if (!picked.fromPdf) return
      event.preventDefault()
      event.clipboardData?.setData('text/plain', picked.text.replace(/\u00a0/g, ' '))
    }
    drawer.addEventListener('copy', onCopy)
    return () => drawer.removeEventListener('copy', onCopy)
  }, [])

  // ---- 下载原文（真正的下载，不再开新标签页）--------------------------------
  const downloadOriginal = useCallback(async () => {
    if (downloading) return
    setDownloading(true)
    setActionError(null)
    try {
      const { blob, disposition } = await requestBlobWithName(fileUrl)
      const fallback = preview?.filename
        || `${title || 'document'}.${preview?.fileType || 'pdf'}`
      saveBlob(blob, filenameFrom(disposition) ?? fallback)
    } catch (e) {
      setActionError((e as Error).message || '下载失败')
    } finally {
      setDownloading(false)
    }
  }, [downloading, fileUrl, preview, title])

  // ---- 拖拽分栏：宽度由用户定，记住选择 ------------------------------------
  //
  // ⚠️ 抽屉贴在**右边缘**，所以往左拖是变宽：新宽 = 起始宽 + (起点 x − 当前 x)。
  //    写成「加上差值」是最容易搞反的一步（第一版就反了）。
  //
  // ⚠️ 当前宽度除了 state 还存一份 ref：`onDragEnd` 里读 `width` 会读到
  //    **闭包生成那一刻的旧值**（拖完存进去的还是拖动前的宽度 —— 实测到过）。
  const widthRef = useRef(width)
  widthRef.current = width

  // 窗口变窄时把抽屉收回来，别把左侧内容挤没了（只加不减的话，在宽屏拖大、
  // 换到窄屏就再也回不来）
  useEffect(() => {
    const onResize = () => setWidth((w) => clampWidth(w, reservedWidth))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [reservedWidth])

  const onDragStart = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    // ⚠️ 指针捕获只是「拖出元素范围后仍能收到事件」的**优化**，不是正确性的前提 ——
    //    所以先立好拖动状态，捕获再单独包 try。它对「不是活动指针」的 id 会抛，
    //    抛在 handler 里会把后面整段带崩，而拖动本身其实还能正常走。
    dragRef.current = { startX: event.clientX, startWidth: width }
    setDragging(true)
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* 见上 */ }
  }

  const onDragMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const next = clampWidth(drag.startWidth + (drag.startX - event.clientX), reservedWidth)
    // ⚠️ 这里必须**同步**写 ref，不能只靠渲染时那句 `widthRef.current = width`：
    //    React 会把这些 pointer 事件里的 setState 一起批处理，拖动全程可能不发生
    //    渲染 —— 于是 onDragEnd 读到的还是拖动**之前**的宽度，存进 localStorage 的
    //    也就是旧值（实测：拖到 880 却存了 720，下次打开又弹回去）。
    widthRef.current = next
    setWidth(next)
  }

  const onDragEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return
    dragRef.current = null
    setDragging(false)
    // 这里同理包 try：没捕获成功时 release 会抛「不是活动指针」
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* 没捕获过就算了 */ }
    saveWidth(widthRef.current) // ⚠️ 用 ref，不是闭包里的 width
  }

  // 标题下方的说明行：citation 保留「第 x 页 · 章节」；preview 显示格式与页码
  // showOcr：扫描件且拿到了 OCR 文本 → 才有「原件图像 / OCR 文本」切换
  const showOcr = kind === 'pdf' && textless && !!ocrText
  const ocrVisible = showOcr && pdfView === 'text'
  let meta: string
  if (citation) {
    meta = `第 ${citation.page} 页${citation.chapter ? ` · ${citation.chapter}` : ''}`
      + (ocrVisible ? ' · OCR 文本' : '')
  } else if (kind === 'pdf') {
    if (ocrVisible) {
      meta = 'PDF · 扫描件 · OCR 文本'
    } else {
      meta = totalPages
        ? `PDF · 第 ${Math.min(currentPage, totalPages)} / ${totalPages} 页${textless ? ' · 扫描件' : ''}`
        : 'PDF · 加载中…'
    }
  } else {
    const typeText = TYPE_LABEL[(preview?.fileType ?? '').toLowerCase()] ?? (preview?.fileType ?? '').toUpperCase()
    meta = kind === 'text' ? `${typeText} · 文本预览` : `${typeText} · 暂不支持在线预览`
  }

  return (
    // ⚠️ 抽屉是 **flex 兄弟节点**，不是 `position: fixed` 的浮层 ——
    //    浮层会盖住左侧内容，而这里要的是「把左侧内容挤窄」（推拉式）。
    //    ⚠️ 宽度由用户拖拽决定（flex-basis + flex:none），所以这里要显式给宽度，
    //       不能再由 CSS 里的 width 规则说了算。
    <aside ref={drawerRef} className={`drawer${dragging ? ' dragging' : ''}`}
           role="dialog" aria-label="原文预览" style={{ flexBasis: width, width }}>
      {/* 拖拽分隔条：贴左边缘 —— 往左拖 = 预览变宽 */}
      <div className="drawer-resizer" role="separator" aria-orientation="vertical"
           aria-label="拖动调整预览宽度" title="拖动调整宽度"
           onPointerDown={onDragStart} onPointerMove={onDragMove}
           onPointerUp={onDragEnd} onPointerCancel={onDragEnd} />

      <header className="drawer-head">
        <div className="drawer-title">
          <strong title={preview?.filename || title}>{title}</strong>
          <div className="muted small">
            {meta}
            {citation?.escalated && <span className="escalated">（越权查看）</span>}
          </div>
        </div>
        <div className="drawer-actions">
          {kind !== 'unsupported' && (
            <>
              <button className="icon-btn" onClick={() => setZoom((z) => clampZoom(z - ZOOM_STEP))}
                      disabled={zoom <= ZOOM_MIN} title="缩小（Ctrl + 滚轮）" aria-label="缩小">
                <Minus size={16} />
              </button>
              <button className="zoom-value small" onClick={() => setZoom(1)}
                      title="恢复 100%" aria-label={`当前缩放 ${Math.round(zoom * 100)}%，点击恢复 100%`}>
                {Math.round(zoom * 100)}%
              </button>
              <button className="icon-btn" onClick={() => setZoom((z) => clampZoom(z + ZOOM_STEP))}
                      disabled={zoom >= ZOOM_MAX} title="放大（Ctrl + 滚轮）" aria-label="放大">
                <Plus size={16} />
              </button>
            </>
          )}
          <button className="link small" onClick={() => void downloadOriginal()}
                  disabled={downloading}>
            {downloading ? '下载中…' : '下载原文'}
          </button>
          <button className="icon-btn" onClick={onClose} title="关闭（Esc）" aria-label="关闭">
            <X size={17} />
          </button>
        </div>
      </header>

      {/* ⚠️ OCR 文本视图下不显示 L4 的「未能精确定位」：扫描件没有 bbox，
          切到 OCR 文本后引用片段已按偏移高亮，「跳到该页」的提示对当前视图不再成立 */}
      {citation && located && !ocrVisible && (
        <div className={`locate-note level-${located.level}`} title={located.note}>
          {located.level === 'L4' ? '未能精确定位（已跳到该页）' : `定位方式：${located.note}`}
        </div>
      )}
      {/* 扫描件：原件图像 / OCR 文本 切换。预览默认落到 OCR 文本（点开就是为了读字与复制）；
          引用模式默认仍看原页（保留落点定位），需要时再切 OCR 文本。 */}
      {showOcr && !error && (
        <div className="drawer-view-switch" role="group" aria-label="视图切换">
          <button
            type="button"
            className={`view-switch-btn${pdfView === 'pages' ? ' active' : ''}`}
            aria-pressed={pdfView === 'pages'}
            onClick={() => setPdfView('pages')}
          >
            原件图像
          </button>
          <button
            type="button"
            className={`view-switch-btn${pdfView === 'text' ? ' active' : ''}`}
            aria-pressed={pdfView === 'text'}
            onClick={() => setPdfView('text')}
          >
            OCR 文本
          </button>
          {textless && pdfView === 'pages' && (
            <span className="muted small view-switch-note">扫描件无文字层，选字请切到 OCR 文本</span>
          )}
          {ocrVisible && citation && (
            <span className="muted small view-switch-note">已按引用片段高亮</span>
          )}
        </div>
      )}
      {/* 预览模式的一行操作提示：选中可复制 / Ctrl+滚轮缩放 —— 新能力的可发现性 */}
      {preview && kind !== 'unsupported' && !error && (
        <div className="locate-note preview-hint">
          {textless && !showOcr
            ? '扫描件无内嵌文字层（未能读取 OCR 文本）· Ctrl + 滚轮缩放 · 可下载原文查看'
            : textless
              ? (ocrVisible
                ? '扫描件已转为 OCR 文本，可选中复制 · Ctrl+C 复制 · Ctrl + 滚轮缩放字号'
                : '原页为扫描图像，选中文字请切到「OCR 文本」· Ctrl + 滚轮缩放')
              : '选中文字后 Ctrl+C 可复制 · Ctrl + 滚轮缩放 · 拖动左边缘调整宽度'}
        </div>
      )}
      {actionError && <div className="drawer-error" role="alert">{actionError}</div>}

      <div className="drawer-body" ref={bodyRef}>
        {kind === 'unsupported' ? (
          <div className="doc-fallback">
            <FileText size={44} strokeWidth={1.4} aria-hidden />
            <p className="doc-fallback-title">{preview?.title}</p>
            <p className="muted small">
              {TYPE_LABEL[(preview?.fileType ?? '').toLowerCase()] ?? (preview?.fileType ?? '').toUpperCase()}
              {' '}格式暂不支持在线预览，请下载原文后查看。
            </p>
            <div className="doc-fallback-actions">
              <button className="btn-new" onClick={() => void downloadOriginal()} disabled={downloading}>
                {downloading ? '下载中…' : '下载原文'}
              </button>
            </div>
          </div>
        ) : error ? (
          <div className="doc-fallback" role="alert">
            <FileText size={40} strokeWidth={1.4} aria-hidden />
            <p className="doc-fallback-title">原文打开失败</p>
            <p className="muted small">{error}</p>
            <div className="doc-fallback-actions">
              <button className="btn-new" onClick={() => setReloadKey((k) => k + 1)}>重新加载</button>
              <button className="btn-new" onClick={() => void downloadOriginal()} disabled={downloading}>
                {downloading ? '下载中…' : '下载原文'}
              </button>
            </div>
          </div>
        ) : kind === 'text' ? (
          text === null ? (
            <div className="muted small pdf-loading">加载原文…</div>
          ) : (
            <div className="doc-text-scroll">
              <pre className="doc-text" style={{ fontSize: `${Math.round(15 * zoom)}px` }}>{text}</pre>
            </div>
          )
        ) : ocrVisible ? (
          <OcrText
            text={ocrText!}
            fontSize={Math.round(15 * zoom)}
            highlight={citation
              ? { start: target?.char_start ?? 0, end: target?.char_end ?? 0 }
              : null}
          />
        ) : pdf && (!citation || located) ? (
          <PdfPages
            pdf={pdf}
            initialPage={located?.page ?? 1}
            rects={located?.rects ?? EMPTY_RECTS}
            zoom={zoom}
            markCited={!!citation}
            onPageChange={setCurrentPage}
          />
        ) : (
          !error && <div className="muted small pdf-loading">加载原文…</div>
        )}
      </div>
    </aside>
  )
}

// ---- 扫描件 OCR 文本视图 -----------------------------------------------------

/**
 * 判断 PDF 有没有内嵌文字层：任意一页能取到非空白文字项即为「有」。
 *
 * ⚠️ 扫描件每页都是一张图片：`getTextContent()` 的 `items` 全是空串，pdf.js 渲染完
 *    文本层里一个 `span` 都没有 —— 预览「选不中字」的根因是数据里就没有文字，
 *    不是样式或事件问题。此时改用入库时 MinerU OCR 产出的规范化文本
 *    （`GET .../text`，见 backend admin.py），它是一段普通文本，原生可选中。
 *
 * ⚠️ 只查前 10 页：正常 PDF 第 1 页就命中；扫描件最多多翻几页空页即可下结论，
 *    几十页的扫描件不必为了判定把每页都读一遍（每页都要解析一次内容流）。
 */
async function pdfHasEmbeddedText(pdf: PDFDocumentProxy): Promise<boolean> {
  const limit = Math.min(pdf.numPages, 10)
  for (let n = 1; n <= limit; n += 1) {
    const page = await pdf.getPage(n)
    const content = await page.getTextContent()
    if (content.items.some((item) => 'str' in item && item.str.trim().length > 0)) return true
  }
  return false
}

/**
 * 扫描件的 OCR 文本视图：复用 `.doc-text` 的排版与字号缩放（`.doc-text` 本来就
 * `user-select: text`），选中后 Ctrl+C / 右键复制走浏览器原生 —— 这里不是 PDF 文本层，
 * `collectSelectedText()` 对非 `.textLayer` 选区直接放行，不做重排。
 *
 * citation 模式下按 `jump_target.char_start/char_end`（规范化文本偏移，与 OCR 文本
 * 同一参照系）标出引用片段并滚到可视区 —— 扫描件没有 bbox，坐标高亮用不了。
 */
function OcrText({ text, fontSize, highlight }: {
  text: string
  fontSize: number
  highlight: { start: number; end: number } | null
}) {
  const markRef = useRef<HTMLElement>(null)
  // ⚠️ 偏移越界（旧索引 / 文本改过版）时宁可不标，也不能让 slice 产出错位高亮
  const start = highlight ? Math.max(0, Math.min(highlight.start, text.length)) : 0
  const end = highlight ? Math.max(start, Math.min(highlight.end, text.length)) : 0
  const hasMark = highlight !== null && end > start

  useEffect(() => {
    if (hasMark) markRef.current?.scrollIntoView({ block: 'center' })
  }, [hasMark, start, end])

  return (
    <div className="doc-text-scroll">
      <pre className="doc-text" style={{ fontSize: `${fontSize}px` }}>
        {hasMark ? (
          <>
            {text.slice(0, start)}
            <mark ref={markRef} className="doc-text-mark">{text.slice(start, end)}</mark>
            {text.slice(end)}
          </>
        ) : text}
      </pre>
    </div>
  )
}

// ---- 整份原文渲染 + 高亮叠加 + 文本层 ----------------------------------------

/**
 * 把**整份 PDF** 按页连续渲染成一块可滚动的阅读区，并按**比例**叠加高亮框。
 *
 * ⚠️ 高亮框用百分比定位（相对页容器），所以缩放 / 容器拖拽 / 窗口变化都只需要
 *    重画 canvas，框自己跟着走 —— 不必重算每个框的像素值。
 *
 * ⚠️ **页面容器先全部建出来、canvas 再按需渲染**：整份一次画完，遇到几十页的
 *    文件会明显卡（每页都要解码 + 渲染）。所以先用 `aspect-ratio` 占好位、
 *    把滚动高度撑对，再只画视口附近的页 —— 滚动条从一开始就是准的，不会边滚边跳。
 *
 * ⚠️ 页面宽度 = `hostWidth × zoom`（页面自己带宽度，`.pdf-inner` 恒为 100%）——
 *    缩放只线性放大一次。canvas 分辨率与文本层共用同一个 scale，保证「看到的」
 *    和「选中的」是同一套坐标。
 */
function PdfPages({ pdf, initialPage, rects, zoom, markCited, onPageChange }: {
  pdf: PDFDocumentProxy
  /** 引用所在页 —— 打开时滚过去（预览模式固定第 1 页） */
  initialPage: number
  /** 该页要高亮的框（比例换算需要它所在页的尺寸） */
  rects: Located['rects']
  zoom: number
  /** 是否给「引用页」描蓝框（仅 citation 模式；预览模式第 1 页不是引用页） */
  markCited: boolean
  /** 当前滚到第几页（顶部那页），用于标题栏的页码指示 */
  onPageChange: (page: number) => void
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map())
  const [hostWidth, setHostWidth] = useState(0)
  // 每页的基准尺寸（scale=1，pt）—— 同一份文件里各页尺寸可以不同（实测第 1 页
  // 是 595×358pt，其余是 595×842pt），必须逐页量
  const [dims, setDims] = useState<Record<number, { w: number; h: number }>>({})
  const [visible, setVisible] = useState<number[]>([initialPage])
  // 滚动位置比例：缩放前后保持「停在文档的同一处」，不然放大一下就被甩到别处
  const ratioRef = useRef(0)
  const zoomRef = useRef(zoom)
  const currentPageRef = useRef(0)

  // 宿主内容宽度 → 渲染分辨率。⚠️ 直接量 getBoundingClientRect，不要只信 RO ——
  //    实测只挂 RO 时拿到的是 0，canvas 会停在默认 300×150 一片空白。
  //    用 useLayoutEffect：要在绘制前量出来，否则首次会留一帧空 canvas。
  useLayoutEffect(() => {
    const host = innerRef.current
    if (!host) return
    let last = 0
    const measure = () => {
      const w = Math.floor(host.getBoundingClientRect().width)
      if (w > 0 && w !== last) { last = w; setHostWidth(w) }
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(host)
    return () => ro.disconnect()
  }, [])

  // 逐页量基准尺寸（撑高度 + 算每页 scale）
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const next: Record<number, { w: number; h: number }> = {}
      for (let n = 1; n <= pdf.numPages; n += 1) {
        const vp = (await pdf.getPage(n)).getViewport({ scale: 1 })
        if (cancelled) return
        next[n] = { w: vp.width, h: vp.height }
      }
      if (!cancelled) setDims(next)
    })()
    return () => { cancelled = true }
  }, [pdf])

  // 只画视口附近的页（前后各一页的余量），并回报「当前页」。
  //
  // ⚠️ 这里**不用 IntersectionObserver** —— 实测它在这个抽屉里一次回调都不触发
  //    （20 个节点都 observe 上了，回调却始终不来），而且不报错、查不出原因。
  //    滚动事件 + 量位置虽然土，但行为确定、能测、不依赖浏览器的隐性前提
  //    （根元素是不是真的滚动祖先、回调会不会被节流）。
  //
  //    页数只有几十，每次滚动量一遍它们的相对位置，代价可以忽略。
  useEffect(() => {
    const root = scrollRef.current
    if (!root) return
    let frame = 0
    const measure = () => {
      const rootTop = root.getBoundingClientRect().top
      const hits: number[] = []
      let current = 1
      pageRefs.current.forEach((el, n) => {
        const rect = el.getBoundingClientRect()
        const rel = rect.top - rootTop
        // 视口上下各留一页的余量
        if (rel < root.clientHeight * 2 && rel + el.offsetHeight > -root.clientHeight) {
          hits.push(n)
        }
        // 顶部已滚过的最后一页 = 当前页
        if (rel <= 24) current = Math.max(current, n)
      })
      hits.sort((a, b) => a - b)
      setVisible((prev) =>
        prev.length === hits.length && prev.every((n, i) => n === hits[i]) ? prev : hits)
      const scrollable = root.scrollHeight - root.clientHeight
      ratioRef.current = scrollable > 0 ? root.scrollTop / scrollable : 0
      if (current !== currentPageRef.current) {
        currentPageRef.current = current
        onPageChange(current)
      }
    }
    const onScroll = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    }
    // ⚠️ 只在尺寸就位后才量：尺寸没到时所有页高都是 0，会被一次性判成「全都可见」，
    //    懒渲染直接失效（实测 20 页全渲染）。
    if (Object.keys(dims).length === 0) return
    measure()
    root.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      root.removeEventListener('scroll', onScroll)
    }
    // ⚠️ zoom 也在依赖里：缩放后页面高度全变，要立刻重算可见页（否则停在顶部的页
    //    在放大后滚到第二页，visible 却还只有第一页）
  }, [dims, zoom, onPageChange])

  // 缩放时保持相对滚动位置（layout effect：等新宽度已经进 DOM 再调 scrollTop）
  useLayoutEffect(() => {
    if (zoomRef.current === zoom) return
    zoomRef.current = zoom
    const root = scrollRef.current
    if (!root) return
    const scrollable = root.scrollHeight - root.clientHeight
    root.scrollTop = Math.max(0, ratioRef.current * scrollable)
  }, [zoom])

  // 打开就滚到引用页。
  useEffect(() => {
    const root = scrollRef.current
    const el = pageRefs.current.get(initialPage)
    if (!root || !el) return
    // ⚠️ 必须等 `dims` 就位（页高定下来）再滚：之前页高是 0，滚完布局一变
    //    位置全错（实测引用页停在下方 1500~2400px 处，等于没跳）。
    if (Object.keys(dims).length === 0) return
    // 预览模式从第 1 页开始 —— 停在最顶上，别把开头 14px 的留白滚掉
    if (initialPage <= 1) { root.scrollTop = 0; return }
    const go = () => {
      // ⚠️ 用相对 rect 算，不要用 offsetTop —— 页容器的 offsetParent 是它自己
      //    （position: relative），offsetTop 拿到的是错的数
      const delta = el.getBoundingClientRect().top - root.getBoundingClientRect().top
      root.scrollTop += delta - 8
    }
    const raf = requestAnimationFrame(go)
    // 抽屉展开动画（~220ms）期间布局还在位移，落定后再校一次
    const timer = setTimeout(go, 320)
    return () => { cancelAnimationFrame(raf); clearTimeout(timer) }
    // ⚠️ 依赖里**不能放 `visible`** —— 滚动会改变 visible，那就是「滚完再滚」的死循环。
    //    它只该在「布局定下来」或「换了引用页」时跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPage, dims])

  // 该画哪些页 = 可见的 ± 1
  const rendered = useMemo(() => {
    const set = new Set<number>()
    for (const n of visible) { set.add(n); set.add(n - 1); set.add(n + 1) }
    return set
  }, [visible])

  // 页面 CSS 宽度 = 宿主宽 × 缩放。所有页同宽，基准尺寸不同 → 每页 scale 不同
  const cssWidth = hostWidth > 0 ? hostWidth * zoom : 0
  // 比例框：PDF 用户空间（左下原点、pt）→ 0-1 比例（左上原点）。
  // ⚠️ 基准是**实测的**引用页宽高，不按 A4 猜 —— 这份文档第 1 页就是 595×358pt，
  //    猜出来的框会整体偏。
  const boxes: Ratio[] = useMemo(() => {
    const cited = dims[initialPage]
    if (!cited) return []
    return rects.map((r) => ({
      left: r.x1 / cited.w,
      top: 1 - r.y2 / cited.h,
      width: (r.x2 - r.x1) / cited.w,
      height: (r.y2 - r.y1) / cited.h,
    }))
  }, [rects, dims, initialPage])

  return (
    <div className="pdf-scroll" ref={scrollRef}>
      <div className="pdf-inner" ref={innerRef}>
        {Array.from({ length: pdf.numPages }, (_, i) => i + 1).map((n) => {
          const dim = dims[n]
          return (
            <div
              key={n}
              data-page={n}
              ref={(el) => { if (el) pageRefs.current.set(n, el) }}
              className={`pdf-page${markCited && n === initialPage ? ' cited' : ''}`}
              style={dim && cssWidth > 0 ? {
                width: cssWidth,
                aspectRatio: `1 / ${dim.h / dim.w}`,
              } : undefined}
            >
              <PageContent
                pdf={pdf}
                pageNumber={n}
                cssWidth={cssWidth}
                enabled={rendered.has(n) && !!dim && cssWidth > 0}
              />
              {n === initialPage && boxes.map((b, i) => (
                <span key={i} className="pdf-highlight" style={{
                  left: `${b.left * 100}%`, top: `${b.top * 100}%`,
                  width: `${b.width * 100}%`, height: `${b.height * 100}%`,
                }} />
              ))}
              <span className="pdf-page-no">{n}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ---- 文本层选区钳制（endOfContent）--------------------------------------------
//
// 现象：从一行文字起拖，终点一旦落到**空白处**（行尾、页边、文本层外），
// 选区会变成下面好几行 / 整页 —— 实测 doc 12 第 2 页拖 `span` 出一行文字
// 只要 dx ≥ 160 就跳成多行，dx ≥ 210 直接选中到文末。
//
// 原因：Chromium 对拖选终点落在非文字区域时，会把端点解析到 DOM 顺序里的下一个
// 文字节点；而 PDF 的文本流顺序和视觉顺序经常相反/错乱（页脚常排在最前），
// 于是端点一跳就是别的行/别的段。
//
// 解法照搬 pdf.js v4 的 `TextLayerBuilder`（pdf_viewer.mjs 的 `#bindMouse` +
// `#enableGlobalSelectionListener`）：每层文本外加一块 `.endOfContent` 占位：
//   · pointerdown（mousedown）时给它 `.active` —— 铺满整层（z-index 0，压在文字
//     span 之下），拖到空白处鼠标命中的是它，而不是层外的兄弟节点/页面；
//   · `selectionchange` 时把它挪到锚点 span 的紧前/紧后并撑满文本层，端点按
//     DOM 顺序落回锚点旁边，不会跳到别的行；
//   · pointerup / 选区离开该层时复位回层底（`inset: 100% 0 0`，相当于零高度）。
// 少任何一步都会退回老毛病，别「简化」。
interface EndGuard {
  end: HTMLDivElement
  onDown: () => void
}

const guardLayers = new Map<HTMLDivElement, EndGuard>()
let guardAbort: AbortController | null = null
// 上一次选区的快照：用来判断拖选方向（锚点在起点还是终点），决定占位插在锚点前还是后
let guardPrevRange: Range | null = null

/** 占位元素归位：贴回层底（不参与命中），清掉临时宽高。 */
function resetEndGuard(end: HTMLDivElement, layer: HTMLDivElement) {
  layer.append(end)
  end.style.width = ''
  end.style.height = ''
  end.classList.remove('active')
}

function resetAllEndGuards() {
  guardLayers.forEach(({ end }, layer) => resetEndGuard(end, layer))
  guardPrevRange = null
}

/** 全局监听只装一次（跨页拖选需要同时管到多层的占位元素）。 */
function ensureEndGuardListeners() {
  if (guardAbort) return
  guardAbort = new AbortController()
  const { signal } = guardAbort
  document.addEventListener('pointerup', resetAllEndGuards, { signal })
  let isFirefox: boolean | undefined
  document.addEventListener('selectionchange', () => {
    const selection = document.getSelection()
    if (!selection || selection.rangeCount === 0) {
      resetAllEndGuards()
      return
    }
    // 哪些层的文字落在当前选区里 —— 只给它们挂「铺满」态，其余复位
    const active = new Set<HTMLDivElement>()
    for (let i = 0; i < selection.rangeCount; i += 1) {
      const range = selection.getRangeAt(i)
      guardLayers.forEach((_guard, layer) => {
        if (!active.has(layer) && range.intersectsNode(layer)) active.add(layer)
      })
    }
    guardLayers.forEach(({ end }, layer) => {
      if (active.has(layer)) end.classList.add('active')
      else resetEndGuard(end, layer)
    })
    if (guardLayers.size === 0) return
    // Firefox 自己处理绝对定位元素的选区边界，挪占位反而会出问题（同 pdf.js）
    isFirefox ??= getComputedStyle(guardLayers.keys().next().value as HTMLDivElement)
      .getPropertyValue('-moz-user-select') === 'none'
    if (isFirefox) return

    const range = selection.getRangeAt(0)
    const prev = guardPrevRange
    // 拖选的「不动端」是 start 还是 end：连着上次的边界就说明锚点没动
    const modifyStart = !!prev && (
      range.compareBoundaryPoints(Range.END_TO_END, prev) === 0 ||
      range.compareBoundaryPoints(Range.START_TO_END, prev) === 0
    )
    let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer
    if (anchor && anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode
    const anchorEl = anchor instanceof Element ? anchor : anchor?.parentElement ?? null
    const layer = anchorEl?.closest('.textLayer') as HTMLDivElement | null
    const guard = layer ? guardLayers.get(layer) : undefined
    if (layer && guard) {
      // 宽高取文本层内联样式（TextLayer 用 --scale-factor 算好的整层尺寸）
      guard.end.style.width = layer.style.width
      guard.end.style.height = layer.style.height
      layer.insertBefore(guard.end, modifyStart ? anchorEl : anchorEl!.nextSibling)
    }
    guardPrevRange = range.cloneRange()
  }, { signal })
}

/** 文本层渲染完成后挂占位元素。 */
function registerEndGuard(layer: HTMLDivElement) {
  const end = document.createElement('div')
  end.className = 'endOfContent'
  layer.append(end)
  const onDown = () => end.classList.add('active')
  layer.addEventListener('mousedown', onDown)
  guardLayers.set(layer, { end, onDown })
  ensureEndGuardListeners()
}

/** 文本层被清空/重建前摘掉登记（DOM 由调用方 replaceChildren 清）。 */
function unregisterEndGuard(layer: HTMLDivElement) {
  const guard = guardLayers.get(layer)
  if (!guard) return
  layer.removeEventListener('mousedown', guard.onDown)
  guardLayers.delete(layer)
  if (guardLayers.size === 0) guardPrevRange = null
}

/**
 * 单页内容：canvas（位图）+ 文本层（透明可选中文字）。
 *
 * `enabled` 为假时只占位不渲染（等滚到附近再画）；滚远了把画布和文本层都放掉
 * （几十页的位图 + 文本节点留着是白占内存）。
 *
 * ⚠️ canvas 与文本层必须用**同一个 viewport**（同一 scale），否则选中框和文字错位。
 * ⚠️ 取消渲染时 pdf.js 会抛 `RenderingCancelledException` —— 那是正常流程，别当错误。
 */
function PageContent({ pdf, pageNumber, cssWidth, enabled }: {
  pdf: PDFDocumentProxy
  pageNumber: number
  cssWidth: number
  enabled: boolean
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const textHost = textRef.current
    if (!canvas || !textHost) return
    if (!enabled || cssWidth <= 0) {
      canvas.width = 0
      canvas.height = 0
      unregisterEndGuard(textHost)
      textHost.replaceChildren()
      return
    }
    let cancelled = false
    let task: { cancel: () => void } | null = null
    let textLayer: pdfjs.TextLayer | null = null

    void (async () => {
      try {
        const page = await pdf.getPage(pageNumber)
        if (cancelled) return
        const base = page.getViewport({ scale: 1 })
        const scale = cssWidth / base.width
        const vp = page.getViewport({ scale })

        // ① canvas 位图
        const dpr = window.devicePixelRatio || 1
        canvas.width = Math.floor(vp.width * dpr)
        canvas.height = Math.floor(vp.height * dpr)
        canvas.style.width = '100%'
        canvas.style.height = '100%'
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        ctx.scale(dpr, dpr)
        task = page.render({ canvasContext: ctx, viewport: vp })
        await (task as unknown as { promise: Promise<void> }).promise
        if (cancelled) return

        // ② 文本层：透明文字叠在画布上 —— 可拖选 / Ctrl+C / 右键复制
        const textContent = await page.getTextContent()
        if (cancelled) return
        textHost.replaceChildren()
        // ⚠️ TextLayer 用 `--scale-factor` 算字号与层尺寸，必须先于构造写好
        textHost.style.setProperty('--scale-factor', String(scale))
        textLayer = new pdfjs.TextLayer({
          textContentSource: textContent,
          container: textHost,
          viewport: vp,
        })
        // 取消时 render 的 promise 会 reject —— 吞掉，别冒成未处理拒绝
        // （真失败时留一条 warn，别让文本层静默消失）
        textLayer.render().then(() => {
          if (cancelled) return
          // 文本层就位后再挂选区钳制占位（要等 span 都在，占位才有参照物）
          unregisterEndGuard(textHost)
          registerEndGuard(textHost)
        }).catch((e) => {
          if (!cancelled) console.warn('文本层渲染失败', pageNumber, e)
        })
      } catch (e) {
        if (cancelled) return
        if ((e as { name?: string }).name !== 'RenderingCancelledException') {
          console.warn('pdf 页面渲染失败', pageNumber, e)
        }
      }
    })()

    return () => {
      cancelled = true
      task?.cancel()
      try { textLayer?.cancel() } catch { /* 已结束 */ }
      unregisterEndGuard(textHost)
      textHost.replaceChildren()
    }
  }, [pdf, pageNumber, cssWidth, enabled])

  return (
    <>
      <canvas ref={canvasRef} className="pdf-canvas" />
      <div ref={textRef} className="textLayer" />
    </>
  )
}

// ---- 四级定位（§4.2.2.4）----------------------------------------------------

/** 把 PyMuPDF 的框（左上角原点、y 向下）换成 PDF 用户空间（左下角原点、y 向上）。 */
function boxToPdf(box: Box, pageHeight: number) {
  return { x1: box.x0, y1: pageHeight - box.bottom, x2: box.x1, y2: pageHeight - box.top }
}

/** 四级定位。**每一级都可能失败，L4 是常态兜底**。 */
export async function locate(pdfDocument: PDFDocumentProxy, citation: Citation): Promise<Located> {
  const target = citation.jump_target
  const page = Math.max(1, target?.page ?? 1)
  const boxes = (target?.boxes ?? []).filter((box) => box.page === page)

  // L1：坐标（主路径）
  if (boxes.length > 0) {
    const viewport = (await pdfDocument.getPage(page)).getViewport({ scale: 1 })
    // ⚠️ 必须按**阅读顺序**排（top 小的在前）：第一个框会被当成滚动锚点，
    //    而 Chroma 里存的 bbox 第一项往往是页脚（页码行）。
    //    锚在页脚上会把整页往上滚过去，高亮全跑到视口外面 —— 实测踩过。
    const ordered = [...boxes].sort((a, b) => a.top - b.top)
    return {
      level: 'L1', page,
      note: `坐标高亮（${boxes.length} 个框）`,
      rects: ordered.map((box) => boxToPdf(box, viewport.height)),
    }
  }

  // L2：该页文本层里找 snippet
  const probe = (citation.snippet ?? '').replace(/\s+/g, '').slice(0, 10)
  if (probe) {
    const rects = await findTextRects(pdfDocument, page, probe)
    if (rects.length > 0) {
      return { level: 'L2', page, note: `文本匹配「${probe}…」`, rects }
    }
  }

  // L3：章节标题（可能不在同一页 —— 往后翻找）
  const chapter = (citation.chapter ?? '').trim()
  if (chapter) {
    for (let candidate = page; candidate <= pdfDocument.numPages; candidate += 1) {
      const rects = await findTextRects(pdfDocument, candidate, chapter.replace(/\s+/g, ''))
      if (rects.length > 0) {
        return { level: 'L3', page: candidate, note: `章节匹配「${chapter}」`, rects }
      }
      if (candidate - page >= 20) break // 别为一条引用翻遍整份文档
    }
  }

  // L4：只跳页
  return { level: 'L4', page, note: '四级定位都未命中', rects: [] }
}

/** 在某一页的文本层里找 needle，返回命中项的坐标（PDF 用户空间）。 */
async function findTextRects(pdfDocument: PDFDocumentProxy, pageNumber: number, needle: string) {
  if (pageNumber > pdfDocument.numPages) return []
  const page = await pdfDocument.getPage(pageNumber)
  const content = await page.getTextContent()

  const items = content.items as Array<{ str: string; transform: number[]; width: number; height: number }>
  let text = ''
  const spans: Array<{ start: number; end: number; item: typeof items[number] }> = []
  for (const item of items) {
    spans.push({ start: text.length, end: text.length + item.str.length, item })
    text += item.str
  }
  // 换行/空格在 PDF 文本层里是分项的 —— 去掉空白再找
  const flat = text.replace(/\s+/g, '')
  if (!flat.includes(needle)) return []
  const hitAt = flat.indexOf(needle)

  // 把「去空白后的下标」映射回原文下标，再取相交的项
  const map: number[] = []
  text.split('').forEach((ch, index) => { if (!/\s/.test(ch)) map.push(index) })
  const from = map[hitAt]
  const to = map[Math.min(hitAt + needle.length - 1, map.length - 1)]

  return spans
    .filter((span) => span.start <= to && span.end > from)
    .map((span) => {
      const item = span.item
      const x = item.transform[4]
      const y = item.transform[5]
      const height = item.height || Math.abs(item.transform[3]) || 10
      return { x1: x, y1: y, x2: x + (item.width || 10), y2: y + height }
    })
}

// ---- 图片缩略图（§4.2.3.3）-------------------------------------------------

/**
 * 按**文件名**现取签名 URL。
 *
 * ⚠️ `images` 里存的是文件名不是 URL：citations 会落库，存 URL 的话
 *    刷新历史会话时图片全部裂图（签名 5 分钟就过期）。
 */
export function CitationImages({ documentId, names }: { documentId: string; names: string[] }) {
  const [urls, setUrls] = useState<Record<string, string>>({})

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const next: Record<string, string> = {}
      for (const name of names) {
        try {
          const data = await request<{ url: string }>(
            `/documents/${documentId}/images/${encodeURIComponent(name)}`,
          )
          next[name] = data.url
        } catch {
          /* 取不到就少一张图，不影响别的 */
        }
      }
      if (!cancelled) setUrls(next)
    })()
    return () => { cancelled = true }
  }, [documentId, names])

  const ready = useMemo(() => names.filter((name) => urls[name]), [names, urls])
  if (ready.length === 0) return null

  return (
    <div className="thumbs">
      {ready.map((name) => (
        <img key={name} src={urls[name]} alt={name} loading="lazy" />
      ))}
    </div>
  )
}
