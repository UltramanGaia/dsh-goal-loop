/**
 * goal-loop Web status strip, browser half.
 *
 * Sits in the composer context stack right below the goal card, using the same
 * `conversation.input.dock` slot, the same dock column geometry, and the same
 * 36px card treatment as `@deepseek-ai/dsh-client-ui-goal`, so the two read as
 * one family (Todo → Goal → Goal loop → Queue).
 *
 * Data comes from the authenticated `/goal-loop/status` route, polled every few
 * seconds; the dock slot supplies the session id, so no RPC plumbing or
 * projection unit is involved.
 */
window.__ModuleLoader__.load({
  id: 'dsh-goal-loop',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const POLL_MS = 3000
    const MAX_DETAIL = 90

    /** Shorten one line of copy without cutting a word in half. */
    function clip(text, limit) {
      const value = String(text ?? '').replace(/\s+/g, ' ').trim()
      return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
    }

    /** Minutes left on the lease, or null when the lease never ends. */
    function remaining(status) {
      if (status.lease.remainingMs === null) return null
      const minutes = Math.round(status.lease.remainingMs / 60000)
      return minutes <= 0 ? '已到期' : `剩 ${minutes}m`
    }

    /** Poll the host route for one session; re-runs when `tick` changes. */
    function useStatus(sessionId, tick) {
      const [status, setStatus] = React.useState(null)
      React.useEffect(() => {
        if (sessionId === undefined || sessionId === null) return undefined
        let cancelled = false
        let timer
        async function load() {
          try {
            const response = await fetch(
              `/goal-loop/status?session=${encodeURIComponent(String(sessionId))}`,
              { credentials: 'same-origin', cache: 'no-store' },
            )
            if (!cancelled && response.ok) setStatus(await response.json())
          } catch {
            // A transient transport failure keeps the previous reading visible.
          }
          if (!cancelled) timer = setTimeout(load, POLL_MS)
        }
        load()
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, [sessionId, tick])
      return status
    }

    /** Send one stop/resume command to the host route. */
    async function act(sessionId, action) {
      const response = await fetch('/goal-loop/status', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: String(sessionId), action }),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      return {
        ok: response.ok && payload !== null && payload.ok === true,
        text: payload !== null && typeof payload.text === 'string'
          ? payload.text
          : payload !== null && typeof payload.error === 'string'
            ? payload.error
            : `HTTP ${response.status}`,
      }
    }

    /** Square glyph for stop. */
    function StopGlyph() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, 'aria-hidden': true, style: { display: 'block' } },
        h('rect', { x: 4.25, y: 4.25, width: 7.5, height: 7.5, rx: 1.6 }))
    }

    /** Play glyph for resume. */
    function PlayGlyph() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M5.4 3.4 12.2 8l-6.8 4.6z' }))
    }

    /** GoalBar's round 28px icon action, reproduced with inline styles. */
    function IconButton({ label, onClick, disabled, children }) {
      const [hovered, setHovered] = React.useState(false)
      const active = hovered && !disabled
      return h('button', {
        type: 'button',
        title: label,
        'aria-label': label,
        disabled,
        onClick,
        onMouseEnter: () => setHovered(true),
        onMouseLeave: () => setHovered(false),
        onFocus: () => setHovered(true),
        onBlur: () => setHovered(false),
        style: {
          boxSizing: 'border-box',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '28px',
          height: '28px',
          padding: 0,
          border: 0,
          borderRadius: '999px',
          background: active ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
          color: active ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-tertiary)',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.4 : 1,
          flex: 'none',
          transition: 'background 120ms ease, color 120ms ease',
        },
      }, children)
    }

    /** Trash glyph for clearing a finished record. */
    function TrashGlyph() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M3.4 5.1h9.2' }),
        h('path', { d: 'M6.2 5.1V3.7h3.6v1.4' }),
        h('path', { d: 'M4.7 5.1l.6 7.2h5.4l.6-7.2' }))
    }

    const ACTIONS = { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' }

    /** Tone of the leading glyph, following the loop's own state machine. */
    function toneOf(status) {
      if (status.goto !== null) return 'attention'
      if (status.status === 'running') return 'running'
      if (status.status === 'done') return 'done'
      return 'idle'
    }

    const TONE = {
      running: 'var(--dsw-alias-success, #2f7d63)',
      attention: 'var(--dsw-alias-warning, #c9820a)',
      done: 'var(--dsw-alias-brand, #3b6fd4)',
      idle: 'var(--dsw-alias-label-tertiary, #8b93a1)',
    }

    /** Strip label for the loop's phase. */
    function labelOf(status) {
      if (status.goto !== null) return '需要你'
      if (status.status === 'running') return '循环'
      if (status.status === 'done') return '已完成'
      if (status.status === 'expired') return '已到期'
      return '已暂停'
    }

    /** The one line of detail after the label. */
    function detailOf(status) {
      const round = `第 ${status.iteration.index}/${status.iteration.total} 轮`
      if (status.goto !== null) return `${status.goto.reasonCode} — ${clip(status.goto.question, MAX_DETAIL)}`
      if (status.status === 'running') {
        const goal = status.goal === null
          ? '当前无目标'
          : `目标 ${status.goal.phase}/${status.goal.activation} ${status.goal.roundsStarted}/${status.goal.maxGoalRounds}`
        return `${round} · ${goal}`
      }
      const reason = status.stop === null ? status.status : status.stop.reasonCode
      return status.stop === null ? reason : `${reason} — ${clip(status.stop.message, MAX_DETAIL)}`
    }

    /** Trailing fact: the lease, or the current objective while running. */
    function trailingOf(status) {
      if (status.status !== 'running' || status.goto !== null) return null
      return remaining(status)
    }

    /** The small loop glyph, drawn in the leading tone colour. */
    function LoopGlyph({ color }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: color,
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block' },
      },
      h('path', { d: 'M13 8a5 5 0 1 1-2.1-4.1' }),
      h('path', { d: 'M11.6 1.6v3h-3' }))
    }

    // Same dock column as GoalBar: card width minus composer clearance and insets.
    const DOCK = {
      boxSizing: 'border-box',
      width: 'calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance)'
        + ' - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset)'
        + ' - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset))',
      margin: '0 auto',
    }

    const BAR = {
      boxSizing: 'border-box',
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      width: '100%',
      maxWidth: 'calc(var(--dsh-composer-card-max-width) - 4 * var(--dsh-composer-dock-inset))',
      height: '36px',
      margin: '0 auto',
      padding: '4px 12px 4px 12px',
      border: 0,
      borderRadius: 'var(--dsw-radius-md)',
      background: 'var(--dsw-specific-menu)',
      boxShadow: 'var(--dsw-elevation-panel)',
      backdropFilter: 'var(--dsw-menu-backdrop-filter)',
      color: 'var(--dsw-alias-label-primary)',
      font: 'inherit',
      overflow: 'hidden',
    }

    const LABEL = { flex: 'none', fontSize: '13px', lineHeight: '24px', fontWeight: 500 }
    const DETAIL = {
      flex: '1 1 auto',
      minWidth: 0,
      fontSize: '13px',
      lineHeight: '20px',
      color: 'var(--dsw-alias-label-primary-dimmed)',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }
    const TRAILING = {
      flex: 'none',
      fontSize: '12px',
      lineHeight: '24px',
      color: 'var(--dsw-alias-label-tertiary)',
      fontVariantNumeric: 'tabular-nums',
    }

    /** The dock card itself. */
    function GoalLoopDock(props) {
      const [tick, setTick] = React.useState(0)
      const [pending, setPending] = React.useState(null)
      const [error, setError] = React.useState(null)
      const status = useStatus(props.sessionId, tick)
      if (status === null || status.active !== true) return null

      const tone = toneOf(status)
      const detail = detailOf(status)
      const trailing = trailingOf(status)
      const canResume = status.status !== 'running' && status.status !== 'done'
      const canStop = status.status === 'running' || status.goto !== null
      const canClear = status.status !== 'running'
      const tip = [
        `任务：${status.mission}`,
        detail,
        status.goto === null
          ? '全部命令：/goal-loop status'
          : '详情：/goal-loop status　　继续：/goal-loop resume',
      ].join('\n')

      async function run(action) {
        if (pending !== null) return
        setPending(action)
        setError(null)
        try {
          const result = await act(props.sessionId, action)
          if (!result.ok) setError(result.text)
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setPending(null)
          setTick(value => value + 1)
        }
      }

      return h('div', { style: DOCK, 'data-goal-loop': status.loopId },
        h('div', { style: BAR, title: tip, role: 'status' },
          h(LoopGlyph, { color: TONE[tone] }),
          h('span', { style: LABEL }, labelOf(status)),
          h('span', {
            style: error === null
              ? DETAIL
              : { ...DETAIL, fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' },
          }, error === null ? detail : error),
          trailing === null ? null : h('span', { style: TRAILING }, trailing),
          h('span', { style: ACTIONS },
            canResume ? h(IconButton, {
              label: '继续这个循环',
              disabled: pending !== null,
              onClick: () => { void run('resume') },
            }, h(PlayGlyph)) : null,
            canStop ? h(IconButton, {
              label: '停止这个循环（不动当前目标的持久状态）',
              disabled: pending !== null,
              onClick: () => { void run('stop') },
            }, h(StopGlyph)) : null,
            canClear ? h(IconButton, {
              label: '清除这条循环记录（账本流水保留）',
              disabled: pending !== null,
              onClick: () => { void run('clear') },
            }, h(TrashGlyph)) : null)))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'goal-loop-status',
          order: 15,
        }, GoalLoopDock))
      },
    }
  },
})
