// Browser half of xyskydive.
// The module loader registers this lazy factory under the package name
// ("xyskydive"); React comes from the browser module table via require().
// The panel sits in the conversation composer dock and talks to the host
// through same-origin /xyskydive/probe/* and /xyskydive/observe/* endpoints.
window.__ModuleLoader__.load({
  id: 'xyskydive',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const HEADERS = { 'x-xyskydive-client': '1' }
    const PROBE_STATUS_TEXT = {
      idle: '空闲',
      running: '探测中',
      stopping: '正在停止',
      done: '已完成',
      failed: '失败',
      stopped: '已停止',
    }

    const styles = {
      panel: {
        width: '100%',
        maxWidth: '860px',
        margin: '0 auto',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        gap: '5px',
        padding: '8px 10px',
        border: '1px solid rgba(128,128,128,0.35)',
        borderRadius: '10px',
        background: 'rgba(128,128,128,0.08)',
        fontSize: '12px',
      },
      bar: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        flexWrap: 'wrap',
      },
      section: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        flexWrap: 'wrap',
        marginTop: '2px',
      },
      title: {
        fontWeight: 600,
        fontSize: '12px',
      },
      sectionTitle: {
        fontWeight: 600,
        fontSize: '11px',
        opacity: 0.85,
        minWidth: '56px',
      },
      test: {
        fontSize: '11px',
        opacity: 0.7,
      },
      button: {
        font: 'inherit',
        fontSize: '12px',
        lineHeight: '18px',
        padding: '2px 10px',
        borderRadius: '6px',
        border: '1px solid currentColor',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      },
      status: {
        fontSize: '11px',
        opacity: 0.8,
      },
      log: {
        margin: 0,
        height: '220px',
        minHeight: '88px',
        maxHeight: '60vh',
        resize: 'vertical',
        overflow: 'auto',
        boxSizing: 'border-box',
        padding: '6px 8px',
        borderRadius: '8px',
        background: 'rgba(127,127,127,0.12)',
        color: 'inherit',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        fontFamily: 'var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
        fontSize: '11px',
        lineHeight: '1.5',
        outline: 'none',
      },
      logHint: {
        fontSize: '10px',
        opacity: 0.65,
      },
      tableWrap: {
        overflowX: 'auto',
        borderRadius: '8px',
        border: '1px solid rgba(128,128,128,0.25)',
      },
      table: {
        width: '100%',
        borderCollapse: 'collapse',
        fontSize: '11px',
      },
      th: {
        textAlign: 'left',
        padding: '4px 8px',
        borderBottom: '1px solid rgba(128,128,128,0.4)',
        fontWeight: 600,
        whiteSpace: 'nowrap',
      },
      td: {
        padding: '3px 8px',
        borderBottom: '1px solid rgba(128,128,128,0.15)',
        whiteSpace: 'nowrap',
        fontVariantNumeric: 'tabular-nums',
      },
      tdNum: {
        padding: '3px 8px',
        borderBottom: '1px solid rgba(128,128,128,0.15)',
        whiteSpace: 'nowrap',
        fontVariantNumeric: 'tabular-nums',
        textAlign: 'right',
      },
      note: {
        fontSize: '10px',
        opacity: 0.7,
        lineHeight: 1.45,
        wordBreak: 'break-word',
      },
    }

    function fmtMs(ms) {
      if (typeof ms !== 'number' || !isFinite(ms)) return '—'
      if (ms >= 1000) return (ms / 1000).toFixed(2) + ' s'
      return Math.round(ms) + ' ms'
    }

    function fmtInt(n) {
      if (typeof n !== 'number' || !isFinite(n)) return '—'
      return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }

    function fmtUsd(v) {
      if (typeof v !== 'number' || !isFinite(v)) return '—'
      return '$' + v.toFixed(5)
    }

    function ReportTable(props) {
      const report = props.report
      if (!report) return null
      const windowMs = report.windowMs || 0
      const pctBase = report.horizonMs || windowMs
      const pctOf = ms => (pctBase > 0 ? Math.round((ms / pctBase) * 1000) / 10 + '%' : '—')
      const display = []
      let llmRow = null
      for (const r of report.rows || []) {
        if (r.key === 'llm') llmRow = r
        display.push(r)
        if (r.key === 'llm' && report.aux && report.aux.count > 0) {
          display.push({
            key: 'aux',
            sub: true,
            label: '└ 辅助调用（如标题生成）',
            count: report.aux.count,
            ms: report.aux.ms,
            pctText: pctOf(report.aux.ms),
            costUsd: report.aux.costUsd,
          })
        }
        if (r.key === 'tools' && Array.isArray(r.tools)) {
          for (const t of r.tools) {
            display.push({
              key: 'tool:' + t.name,
              sub: true,
              label: '└ ' + t.name + (t.errors ? `（${t.errors} 次失败）` : ''),
              count: t.count,
              ms: t.ms,
              pctText: pctOf(t.ms),
            })
          }
          for (const t of Array.isArray(r.nested) ? r.nested : []) {
            display.push({
              key: 'nested:' + t.name,
              sub: true,
              label: '└ ' + t.name + '（嵌套调用，已含在上方工具耗时内）',
              count: t.count,
              ms: t.ms,
              pctText: '—',
            })
          }
        }
      }
      const totals = report.totals || {}
      const cacheNote =
        llmRow && typeof llmRow.cacheReadTokens === 'number' && llmRow.cacheReadTokens > 0
          ? `；输入 tokens = 未命中 ${fmtInt(llmRow.uncachedInputTokens || 0)} + 缓存命中 ${fmtInt(llmRow.cacheReadTokens)}` +
            (llmRow.cacheWriteTokens ? ` + 缓存写入 ${fmtInt(llmRow.cacheWriteTokens)}` : '')
          : ''
      return h(
        'div',
        { 'data-xyskydive': 'report' },
        h(
          'div',
          { style: styles.tableWrap },
          h(
            'table',
            { style: styles.table },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', { style: styles.th }, '阶段'),
                h('th', { style: styles.th }, '次数'),
                h('th', { style: styles.th }, '耗时'),
                h('th', { style: styles.th }, '占比'),
                h('th', { style: styles.th }, '输入 tokens'),
                h('th', { style: styles.th }, '输出 tokens'),
                h('th', { style: styles.th }, '估算成本'),
              ),
            ),
            h(
              'tbody',
              null,
              display.map(r =>
                h(
                  'tr',
                  { key: r.key, style: r.sub ? { opacity: 0.85 } : undefined },
                  h('td', { style: styles.td }, r.label),
                  h('td', { style: styles.tdNum }, r.count == null || r.count === 0 ? '—' : fmtInt(r.count)),
                  h('td', { style: styles.tdNum }, fmtMs(r.ms)),
                  h('td', { style: styles.tdNum }, r.pctText != null ? r.pctText : (typeof r.pct === 'number' ? r.pct + '%' : '—')),
                  h('td', { style: styles.tdNum }, typeof r.inputTokens === 'number' ? fmtInt(r.inputTokens) : '—'),
                  h('td', { style: styles.tdNum }, typeof r.outputTokens === 'number' ? fmtInt(r.outputTokens) : '—'),
                  h('td', { style: styles.tdNum }, typeof r.costUsd === 'number' ? fmtUsd(r.costUsd) : '—'),
                ),
              ),
              h(
                'tr',
                { key: '__total' },
                h('td', { style: Object.assign({}, styles.td, { fontWeight: 600 }) }, '合计'),
                h('td', { style: Object.assign({}, styles.tdNum, { fontWeight: 600 }) }, fmtInt(totals.count)),
                h('td', { style: Object.assign({}, styles.tdNum, { fontWeight: 600 }) }, fmtMs(windowMs)),
                h('td', { style: Object.assign({}, styles.tdNum, { fontWeight: 600 }) }, '100%'),
                h('td', { style: Object.assign({}, styles.tdNum, { fontWeight: 600 }) }, fmtInt(totals.inputTokens)),
                h('td', { style: Object.assign({}, styles.tdNum, { fontWeight: 600 }) }, fmtInt(totals.outputTokens)),
                h('td', { style: Object.assign({}, styles.tdNum, { fontWeight: 600 }) }, fmtUsd(totals.costUsd)),
              ),
            ),
          ),
        ),
        h(
          'div',
          { style: Object.assign({}, styles.note, { marginTop: '4px' }) },
          `观测窗口 ${fmtMs(windowMs)}` +
            (report.overrunMs > 0
              ? `（关闭后补记延伸 +${fmtMs(report.overrunMs)}，占比按 ${fmtMs(pctBase)} 计）`
              : '') +
            `；模型：${(report.models || []).join(', ') || '—'}；` +
            `CUA 原生操作发生在工具执行内部，不重复计入合计${cacheNote}。`,
        ),
        report.pricing &&
          h(
            'div',
            { style: styles.note },
            `成本口径：${report.pricing.label || ''} ${report.pricing.assumption || ''}`,
          ),
      )
    }

    function XyskydivePanel() {
      const [probe, setProbe] = React.useState({ status: 'idle', lines: [] })
      const [probeNote, setProbeNote] = React.useState('')
      const [obs, setObs] = React.useState({ open: false, pending: 0, lines: [], report: null })
      const [obsNote, setObsNote] = React.useState('')

      const pollTimer = React.useRef(null)
      const obsTimer = React.useRef(null)
      const obsClosedAt = React.useRef(0)
      const probeStick = React.useRef(true)
      const obsStick = React.useRef(true)
      const logRef = React.useRef(null)
      const obsLogRef = React.useRef(null)
      const mounted = React.useRef(true)

      /* ---------------- probe ---------------- */

      function stopPolling() {
        if (pollTimer.current !== null) {
          clearInterval(pollTimer.current)
          pollTimer.current = null
        }
      }

      async function refresh() {
        try {
          const res = await fetch('/xyskydive/probe/state', { headers: HEADERS, cache: 'no-store' })
          if (!res.ok) return null
          const data = await res.json()
          if (!mounted.current) return data
          setProbe({
            status: data.status || 'idle',
            lines: Array.isArray(data.lines) ? data.lines : [],
          })
          return data
        } catch {
          return null
        }
      }

      function startPolling() {
        stopPolling()
        pollTimer.current = setInterval(async () => {
          const data = await refresh()
          if (data && data.status !== 'running' && data.status !== 'stopping') stopPolling()
        }, 350)
      }

      async function onStart() {
        setProbeNote('正在启动…')
        try {
          const res = await fetch('/xyskydive/probe/start', { method: 'POST', headers: HEADERS })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) {
            setProbeNote('启动失败：' + (data.error || 'HTTP ' + res.status))
            return
          }
          setProbeNote('已启动探测 #' + data.runId)
          probeStick.current = true
          setProbe({ status: 'running', lines: [] })
          await refresh()
          startPolling()
        } catch (e) {
          setProbeNote('启动失败：' + (e && e.message ? e.message : String(e)))
        }
      }

      async function onStop() {
        try {
          const res = await fetch('/xyskydive/probe/stop', { method: 'POST', headers: HEADERS })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) {
            setProbeNote('停止失败：' + (data.error || 'HTTP ' + res.status))
            return
          }
          setProbeNote(data.message || (data.stopped ? '已请求停止' : '当前没有进行中的探测'))
          const after = await refresh()
          if (after && after.status !== 'running' && after.status !== 'stopping') stopPolling()
        } catch (e) {
          setProbeNote('停止失败：' + (e && e.message ? e.message : String(e)))
        }
      }

      /* ---------------- observation ---------------- */

      function stopObsPolling() {
        if (obsTimer.current !== null) {
          clearInterval(obsTimer.current)
          obsTimer.current = null
        }
      }

      async function refreshObs() {
        try {
          const res = await fetch('/xyskydive/observe/state', { headers: HEADERS, cache: 'no-store' })
          if (!res.ok) return null
          const data = await res.json()
          if (!mounted.current) return data
          setObs({
            open: !!data.open,
            pending: typeof data.pending === 'number' ? data.pending : 0,
            lines: Array.isArray(data.lines) ? data.lines : [],
            report: data.report || null,
          })
          return data
        } catch {
          return null
        }
      }

      function startObsPolling(afterClose) {
        stopObsPolling()
        obsClosedAt.current = afterClose ? Date.now() : 0
        obsTimer.current = setInterval(async () => {
          const data = await refreshObs()
          if (!data) return
          if (data.open) {
            obsClosedAt.current = 0
            return
          }
          const pending = typeof data.pending === 'number' ? data.pending : 0
          const stillWaiting = pending > 0 && (!obsClosedAt.current || Date.now() - obsClosedAt.current < 180000)
          if (!stillWaiting) {
            stopObsPolling()
            if (obsClosedAt.current) {
              obsClosedAt.current = 0
              setObsNote(pending > 0 ? '观测已关闭 · 仍有调用未结束，已停止等待' : '观测已关闭 · 补记完成')
            }
          }
        }, 500)
      }

      async function onOpenObs() {
        try {
          const res = await fetch('/xyskydive/observe/start', { method: 'POST', headers: HEADERS })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) {
            setObsNote('打开失败：' + (data.error || 'HTTP ' + res.status))
            return
          }
          setObsNote('观测 #' + data.windowId + ' 已打开')
          obsStick.current = true
          await refreshObs()
          startObsPolling()
        } catch (e) {
          setObsNote('打开失败：' + (e && e.message ? e.message : String(e)))
        }
      }

      async function onCloseObs() {
        try {
          const res = await fetch('/xyskydive/observe/stop', { method: 'POST', headers: HEADERS })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) {
            setObsNote('关闭失败：' + (data.error || 'HTTP ' + res.status))
            return
          }
          const after = await refreshObs()
          const pending = after && typeof after.pending === 'number' ? after.pending : 0
          if (pending > 0) {
            setObsNote(`观测已关闭 · 仍有 ${pending} 个进行中的调用，完成后自动补记`)
            startObsPolling(true)
          } else {
            setObsNote(data.message || '观测已关闭')
            stopObsPolling()
          }
        } catch (e) {
          setObsNote('关闭失败：' + (e && e.message ? e.message : String(e)))
        }
      }

      /* ---------------- lifecycle ---------------- */

      React.useEffect(() => {
        mounted.current = true
        refresh().then(data => {
          if (data && (data.status === 'running' || data.status === 'stopping')) startPolling()
        })
        refreshObs().then(data => {
          if (data && data.open) startObsPolling()
          else if (data && data.pending > 0) startObsPolling(true)
        })
        return () => {
          mounted.current = false
          stopPolling()
          stopObsPolling()
        }
      }, [])

      // Only auto-follow the newest line while the user is already at the
      // bottom; scrolling up keeps the historical output in place.
      React.useEffect(() => {
        const el = logRef.current
        if (el && probeStick.current) el.scrollTop = el.scrollHeight
      }, [probe.lines])

      React.useEffect(() => {
        const el = obsLogRef.current
        if (el && obsStick.current) el.scrollTop = el.scrollHeight
      }, [obs.lines])

      function onLogScroll(stickRef) {
        return e => {
          const el = e.currentTarget
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
        }
      }

      const probeStatus = probe.status || 'idle'
      const probeLabel = PROBE_STATUS_TEXT[probeStatus] || probeStatus
      const obsLabel = obs.open ? '观测中' : obs.report ? (obs.pending > 0 ? '已关闭 · 补记中' : '已关闭') : '未开始'

      return h(
        'div',
        { 'data-xyskydive': 'panel', style: styles.panel },
        h(
          'div',
          { style: styles.bar },
          h('span', { style: styles.title }, 'xyskydive'),
          h('span', { style: styles.test }, '测试xy'),
        ),
        h(
          'div',
          { style: styles.section },
          h('span', { style: styles.sectionTitle }, '能力探测'),
          h(
            'button',
            {
              type: 'button',
              onClick: onStart,
              style: styles.button,
              'data-xyskydive-action': 'probe-start',
            },
            '启动探测',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: onStop,
              style: styles.button,
              'data-xyskydive-action': 'probe-stop',
            },
            '停止探测',
          ),
          h('span', { style: styles.status }, `状态：${probeLabel}${probeNote ? ' · ' + probeNote : ''}`),
          h('span', { style: styles.logHint }, '日志可滚动 · 右下角可拖动调高'),
        ),
        h(
          'pre',
          {
            ref: logRef,
            style: styles.log,
            onScroll: onLogScroll(probeStick),
            tabIndex: 0,
            title: '可上下滚动查看历史日志，右下角可拖动调整高度',
            'data-xyskydive-log': 'probe',
          },
          probe.lines.length ? probe.lines.join('\n') : '（点击「启动探测」查看结果日志）',
        ),
        h(
          'div',
          { style: styles.section },
          h('span', { style: styles.sectionTitle }, '运行观测'),
          h(
            'button',
            {
              type: 'button',
              onClick: onOpenObs,
              style: styles.button,
              'data-xyskydive-action': 'observe-open',
            },
            '打开观测',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: onCloseObs,
              style: styles.button,
              'data-xyskydive-action': 'observe-close',
            },
            '关闭观测',
          ),
          h('span', { style: styles.status }, `状态：${obsLabel}${obsNote ? ' · ' + obsNote : ''}`),
          h('span', { style: styles.logHint }, '日志可滚动 · 右下角可拖动调高'),
        ),
        h(
          'pre',
          {
            ref: obsLogRef,
            style: styles.log,
            onScroll: onLogScroll(obsStick),
            tabIndex: 0,
            title: '可上下滚动查看历史日志，右下角可拖动调整高度',
            'data-xyskydive-log': 'observe',
          },
          obs.lines.length ? obs.lines.join('\n') : '（点击「打开观测」后，这里显示 LLM / 工具 / CUA 调用日志，关闭时给出分阶段耗时与成本表）',
        ),
        obs.report ? h(ReportTable, { report: obs.report }) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'xyskydive-dock',
              order: 50,
            },
            XyskydivePanel,
          ),
        )
      },
    }
  },
})
