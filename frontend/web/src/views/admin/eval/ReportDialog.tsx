/**
 * 评测报告弹窗（§6.6）—— 版式照参考图逐字核过。
 *
 * ⚠️ **算式与达标判断一律来自服务端**（§7.1）：这里只负责显示。
 *    前端拼公式就会出现「同一份数据算出两个分」。
 *
 * ⚠️ **缺项显示「—」，不显示 0**（决策 13）：拿不齐的数凑平均值，
 *    比不给数更误导 —— 它看起来像个结论。服务端把缺项给成 `null`，
 *    这里只需要不把 `null` 当成 0 渲染。
 */
import { useEffect } from 'react'

import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import type { EvalReport, EvalReportCase, EvalRunDetail } from '@/api/eval'

/**
 * 四张卡全「—」时**为什么**空 —— 三种要分开说（§7.1），否则就是哑谜：
 *   ① 环境不在 → 指向文档；② 跑了但有指标没算出来 → 说错在哪；
 *   ③ 环境好、没报错、四项却都空 → 这一轮没有可评分的样本。
 * 三种都写成同一句「没有可评分的样本」的话，会和下面结论条里那句
 * 「ragas 环境不可用」自相矛盾。
 */
function whyMissing(report: EvalReport | undefined): string {
  // ⚠️ 错误原文可能是一整段后端输出（库里真有一条 349 字的 JSON）。短的照原样
  //    留着（那才是有用的诊断），长的截断 —— 全文仍在悬停提示里。
  const first = report?.ragas_errors?.[0]
  const errs = first
    ? (first.length > 60 ? `${first.slice(0, 60)}…` : first)
    : undefined
  if (report?.ragas_available === false) {
    return errs ? `ragas 没跑起来（${errs}）` : 'ragas 没跑起来'
  }
  if (errs) return `部分指标没算出来：${errs}`
  if (report?.dialogue_mode === 'multi') {
    const ref = report.multi_turn?.turns_with_reference
    if (typeof ref === 'number') {
      return `这两项需要有逐轮标准答案；当前评测集只有 ${ref} 轮有答案`
    }
  }
  return '没有可评分的样本'
}

const fmtRate = (v: unknown) => (typeof v === 'number' ? v.toFixed(3) : '—')

/** 卡片的中文名与**逐字**照抄参考图的提示语（§6.6 的表）。 */
const CARD: Record<string, { label: string; en: string; badge: string; hint: string }> = {
  context_recall: {
    label: '上下文召回', en: 'Context Recall', badge: '找资料',
    hint: '标准答案里说的东西，检索找回来了吗',
  },
  context_precision: {
    label: '上下文精度', en: 'Context Precision', badge: '找资料',
    hint: '找回来的资料里，有用的排在前面吗',
  },
  faithfulness: {
    label: '忠实度', en: 'Faithfulness', badge: '写答案',
    hint: '答案里每句话，在资料里有出处吗（有没有编）',
  },
  answer_relevancy: {
    label: '答案相关性', en: 'Answer Relevancy', badge: '写答案',
    hint: '答案是在回答这个问题吗（有没有跑题）',
  },
}

const COLUMNS: { key: keyof EvalReportCase; label: string }[] = [
  { key: 'context_recall', label: '召回' },
  { key: 'context_precision', label: '精度' },
  { key: 'faithfulness', label: '忠实度' },
  { key: 'answer_relevancy', label: '相关性' },
  { key: 'score', label: '均分' },
]

const fmt = (v: unknown) => (v === null || v === undefined ? '—' : String(v))

function statusText(status: string): string {
  return { pending: '排队中', running: '评测中', done: '已完成', failed: '失败' }[status]
    ?? status
}

export function ReportDialog({ detail, onClose }: {
  detail: EvalRunDetail
  onClose: () => void
}) {
  const report: EvalReport | undefined = detail.report ?? undefined
  const cards = report?.metrics ?? []
  const composite = report?.composite_score ?? null
  const missingWhy = whyMissing(report)
  const mode = detail.dialogue_mode ?? report?.dialogue_mode ?? 'single'
  const multi = (mode === 'multi'
    ? report?.multi_turn
    : null) as Record<string, unknown> | null | undefined

  // 确保每次打开都从报告顶部开始：滚到顶 + 把焦点放到标题上。
  useEffect(() => {
    const title = document.getElementById('report-dialog-title')
    const content = title?.closest<HTMLElement>('[data-slot=dialog-content]')
    if (!title || !content) return
    const raf = requestAnimationFrame(() => {
      content.scrollTop = 0
      title.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(raf)
  }, [])

  return (
    <Dialog open onOpenChange={v => { if (!v) onClose() }}>
      {/* ⚠️ 默认焦点会落到最下面的「关闭」按钮，把弹窗滚到底。
          这里显式把初始焦点放到顶部标题，打开报告时始终从顶部开始看。 */}
      <DialogContent
        className="max-h-[92vh] w-[96vw] overflow-y-auto sm:max-w-7xl"
        initialFocus={() => document.getElementById('report-dialog-title')}
      >
        <DialogHeader className="pt-8">
          <DialogTitle id="report-dialog-title" tabIndex={-1}
                       className="text-[25px] leading-snug font-semibold outline-none">
            评测报告
          </DialogTitle>
        </DialogHeader>

        {/* 头一行：评测集 / 策略 / 用例数 / 综合得分（§6.6） */}
        <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
          <span>评测集：{detail.set_name ?? '—'}</span>
          <span className="text-muted-foreground">
            对话模式：{mode === 'multi' ? '多轮' : '单轮'}
          </span>
          <span className="text-muted-foreground">策略：{detail.config_label}</span>
          {/* ⚠️ RAGAS 四项只算在**作答（未拒答）**的题上（拒答不送，见 eval/runner.py），
              所以分母必须和用例数并排摆着 —— 老轮次没有这个字段，就不显示。
              这是**整轮**的计数（有几道题拿到了分）；每张卡各自的均值分母在卡片上
              （单题判官失败的行值全 None、不算有分，各指标可以不同）。 */}
          <span className="text-muted-foreground">
            用例 {detail.total_cases ?? 0} 条
            {typeof report?.ragas_scored_turns === 'number'
              ? `（RAGAS 打分 ${report.ragas_scored_turns} 轮）`
              : typeof report?.ragas_scored_cases === 'number'
                ? `（RAGAS 打分 ${report.ragas_scored_cases} 条）`
                : ''}
          </span>
          {detail.status !== 'done' && (
            <span className="text-amber-700 dark:text-amber-500">
              状态：{statusText(detail.status)}
            </span>
          )}
          <span>
            综合得分{' '}
            <b className="text-base">{composite === null ? '—' : composite.toFixed(4)}</b>
          </span>
        </div>

        {/* 失败轮次：这一页没有分数可看，把原因写在最显眼处 */}
        {detail.error && (
          <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
            这一轮失败了：{detail.error}
          </p>
        )}

        {/* 多轮结构指标（§6.5）：四张卡上方单独一行 */}
        {multi && (
          <div className="grid grid-cols-2 gap-2 rounded-md bg-secondary/40 p-3 text-xs sm:grid-cols-3 lg:grid-cols-6">
            <span>路由准确率 <b>{fmtRate(multi.route_accuracy)}</b></span>
            <span>澄清准确率 <b>{fmtRate(multi.clarify_accuracy)}</b></span>
            <span>检索命中率 <b>{fmtRate(multi.retrieval_hit_rate)}</b></span>
            <span>消解锚点命中率 <b>{fmtRate(multi.resolve_anchor_hit_rate)}</b></span>
            <span>引用支持率 <b>{fmtRate(multi.citation_support_rate)}</b></span>
            <span>
              不支持引用 <b>{Number(multi.unsupported_markers ?? 0)}</b> 处 /{' '}
              <b>{Number(multi.unsupported_citations ?? 0)}</b> 句
            </span>
          </div>
        )}

        {/* 四张卡：浅灰底、圆角；中文名粗体 + 英文名灰色小字压在下面 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {cards.map(c => {
            const meta = CARD[c.key] ?? { label: c.key, en: c.key, badge: '', hint: '' }
            const missing = c.score === null || c.score === undefined
            return (
              <div key={c.key} className="rounded-lg bg-gray-100 p-4 dark:bg-gray-800">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="font-semibold">{meta.label}</p>
                    <p className="text-xs text-muted-foreground">{meta.en}</p>
                  </div>
                  {meta.badge && (
                    <span className="rounded bg-background px-1.5 py-0.5 text-xs text-muted-foreground">
                      {meta.badge}
                    </span>
                  )}
                </div>
                {/* 分数大号：达标绿色、未达标红色；缺项是灰色的「—」 */}
                <p className={`mt-3 text-2xl font-semibold ${
                  missing ? 'text-muted-foreground'
                    : c.passed ? 'text-success' : 'text-destructive'
                }`}>
                  {missing ? '—' : c.score!.toFixed(4)}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">{meta.hint}</p>
                {/* ⚠️ `line-clamp-2` + `title`：`ragas_errors` 里可能是后端整段输出
                    （实测 349 字的一串 JSON），铺在卡片里会把四张卡都撑成一屏高。
                    夹住显示、全文放悬停里 —— 要排查的人照样看得到，不排查的人不被打扰。*/}
                <p className={`mt-2 line-clamp-2 text-xs ${
                  missing ? 'text-muted-foreground'
                    : c.passed ? 'text-success' : 'text-destructive'
                }`}
                   title={missing ? (report?.ragas_errors?.join('；') || missingWhy) : undefined}>
                  {/* ⚠️ 分母就写在**这张卡自己的分数旁边**（`scored_cases`，服务端算的）：
                      各指标的均值分母可以不同（判官偶发单题失败）—— 决不拿整轮的大数字盖上来。 */}
                  {missing
                    ? missingWhy
                    : `${c.passed ? '达标' : '未达标'}（≥ ${c.threshold}`
                      + (typeof (c.scored_samples ?? c.scored_cases) === 'number'
                        ? `，${c.scored_samples ?? c.scored_cases} ${
                          c.sample_unit === 'turn' ? '轮' : '题'}有分`
                        : '')
                      + '）'}
                </p>
              </div>
            )
          })}
        </div>

        {/* 结论条：浅绿底（服务端给的句子，前端不拼） */}
        {report?.verdict && (
          <p className={`line-clamp-3 rounded-md px-3 py-2 text-sm ${
            composite === null
              ? 'bg-muted text-muted-foreground'
              : 'bg-success/10 text-success'
          }`} title={report.verdict}>
            {report.verdict}
          </p>
        )}

        {/* 逐题明细 */}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1080px] text-sm">
            <thead className="bg-secondary/50 text-left text-foreground [&_th]:py-3 [&_th]:whitespace-nowrap [&_th]:text-[15px] [&_th]:font-semibold">
              <tr>
                <th className="px-3 pl-4">问题</th>
                <th className="px-3">标准答案</th>
                <th className="px-3">生成的答案</th>
                <th className="px-5">轮数</th>
                {/* ⚠️ 这六列的表头必须 `whitespace-nowrap`：表格是 `w-full`，
                    三个文字列吃掉大部分宽度之后，指标列只剩 40 多像素 ——
                    「忠实度」会被拆成**一列一个字**竖着排。让表头撑开列宽，
                    值本身只有几位数，撑开也不会浪费。 */}
                {COLUMNS.map(c => (
                  <th key={String(c.key)} className="px-5">{c.label}</th>
                ))}
                <th className="px-5">失败原因</th>
              </tr>
            </thead>
            <tbody>
              {(detail.cases ?? []).map((row, i) => (
                <tr key={row.case_id ?? `row-${i}`}
                    className="border-t border-border align-top even:bg-secondary/30">
                  <td className="min-w-56 max-w-sm py-3 pr-3 pl-4">{row.question ?? '—'}</td>
                  <td className="min-w-28 max-w-48 py-3 pr-3 pl-3 text-muted-foreground">
                    {row.ground_truth || '—'}
                  </td>
                  {/* 「生成的答案」最多显示 6 行、最少撑 3 行，超出 6 行在单元格内滚动。
                      行高固定 leading-5（20px）：3 行 = 60px，6 行 = 120px。 */}
                  <td className="min-w-64 max-w-md py-3 pr-3 pl-3 whitespace-pre-wrap">
                    <div className="min-h-[60px] max-h-[120px] overflow-y-auto leading-5">
                      {row.answer || '—'}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-5 py-3">{row.turns?.length || '—'}</td>
                  {COLUMNS.map(c => (
                    <td key={String(c.key)} className="whitespace-nowrap px-5 py-3 tabular-nums">
                      {fmt(row[c.key])}
                    </td>
                  ))}
                  {/* 这一列大多数时候是空的，**这是对的**：只有真跑挂了才填，
                      拒答不算失败（决策 20）——「系统正确地说了不知道」是正常结果 */}
                  <td className="min-w-32 max-w-xs px-5 py-3 text-destructive">{row.error || ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {(detail.cases ?? []).length === 0 && (
            <p className="py-4 text-center text-sm text-muted-foreground">这一轮没有逐题结果</p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
