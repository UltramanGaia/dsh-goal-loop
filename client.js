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
    /** Client session service, bound in apply() so the panel can speak for the user. */
    let clientSessions
    /** Right-Sidebar navigation controller, bound in apply(). */
    let clientSidebarRight
    /** Tab type id: also the key its body and title register under. */
    const PANEL_ID = 'dsh-goal-loop'
    const MAX_DETAIL = 90

    /** Shorten one line of copy without cutting a word in half. */
    function clip(text, limit) {
      const value = String(text ?? '').replace(/\s+/g, ' ').trim()
      return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
    }

    /** Minutes left on the lease, or null when the lease never ends. */
    function remaining(status) {
      if (status.lease.remainingMs === null) return '∞'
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
    async function act(sessionId, action, extra) {
      const response = await fetch('/goal-loop/status', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: String(sessionId), action, ...(extra ?? {}) }),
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
          background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
          color: active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.4 : 1,
          flex: 'none',
          transition: 'background 120ms ease, color 120ms ease',
        },
      }, children)
    }

    /** Close glyph. */
    function CrossGlyph() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M4.5 4.5l7 7M11.5 4.5l-7 7' }))
    }

    /** Pencil glyph for the hand-off form. */
    function PencilGlyph() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M10.4 2.9 13.1 5.6 6.2 12.5 2.9 13.1 3.5 9.8z' }))
    }

    /** Trash glyph for clearing a finished record. */
    function TrashGlyph() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M3.4 5.1h9.2' }),
        h('path', { d: 'M6.2 5.1V3.7h3.6v1.4' }),
        h('path', { d: 'M4.7 5.1l.6 7.2h5.4l.6-7.2' }))
    }

    const ACTIONS = { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none', marginLeft: 'auto' }

    /** Tone of the leading glyph, following the loop's own state machine. */
    function toneOf(status) {
      if (status.goto !== null) return 'attention'
      if (status.status === 'running') return 'running'
      if (status.status === 'done') return 'done'
      return 'idle'
    }

    const TONE = {
      running: 'var(--dsw-alias-state-success-primary)',
      attention: 'var(--dsw-alias-state-warn-primary)',
      done: 'var(--dsw-alias-brand-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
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
      const round = status.iteration.total > 0
        ? `第 ${status.iteration.index}/${status.iteration.total} 轮`
        : `第 ${status.iteration.index} 轮`
      if (status.goto !== null) return `${status.goto.reasonCode} — ${clip(status.goto.question, MAX_DETAIL)}`
      if (status.status === 'running') {
        const current = status.goal !== null && typeof status.goal.objective === 'string'
          ? status.goal.objective
          : status.iteration.current === null ? '当前无目标' : status.iteration.current.objective
        return `${round} · ${clip(current, MAX_DETAIL)}`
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
      color: 'var(--dsw-alias-label-secondary)',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }
    const TRAILING = {
      flex: 'none',
      fontSize: '12px',
      lineHeight: '24px',
      color: 'var(--dsw-alias-label-secondary)',
      opacity: 0.7,
      fontVariantNumeric: 'tabular-nums',
    }


    const FIELD_ROW = { display: 'flex', alignItems: 'center', gap: '10px' }
    const INPUT = {
      boxSizing: 'border-box',
      flex: '1 1 auto',
      minWidth: 0,
      height: '28px',
      padding: '0 8px',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 'var(--dsw-radius-sm, 6px)',
      background: 'var(--dsw-alias-bg-layer-1)',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: '13px',
      lineHeight: '20px',
      font: 'inherit',
      outline: 'none',
    }
    const NUMBER = { ...INPUT, flex: '0 0 72px', colorScheme: 'light dark' }
    const TEXT_BUTTON = {
      boxSizing: 'border-box',
      height: '28px',
      padding: '0 12px',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 'var(--dsw-radius-sm, 6px)',
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: '13px',
      cursor: 'pointer',
    }
    const PRIMARY_BUTTON = {
      ...TEXT_BUTTON,
      border: '1px solid var(--dsw-alias-brand-primary)',
      background: 'var(--dsw-alias-brand-primary)',
      color: 'var(--dsw-alias-bg-base)',
      fontWeight: 500,
    }

    const STAY = '-1'

    /** Mid-flight edit: the mission and the two loop knobs. */
    function EditForm(props) {
      const status = props.status
      const [mission, setMission] = React.useState(status.mission)
      const [minutes, setMinutes] = React.useState(STAY)
      const [iterations, setIterations] = React.useState(STAY)
      const [error, setError] = React.useState(null)
      const [pending, setPending] = React.useState(false)

      const initial = React.useMemo(() => ({ mission: status.mission }), [])
      const dirty = mission !== initial.mission || minutes !== STAY || iterations !== STAY
      const canSave = dirty && !pending

      async function submit() {
        if (!canSave) return
        setPending(true)
        setError(null)
        const payload = { mission }
        if (minutes !== STAY) payload.minutes = Number(minutes)
        if (iterations !== STAY) payload.iterations = Number(iterations)
        try {
          const result = await act(props.sessionId, 'update', payload)
          if (!result.ok) setError(result.text)
          else props.onDone()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setPending(false)
        }
      }

      const mini = { ...INPUT, height: '26px', fontSize: '12px' }

      return h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '2px' },
        onKeyDown: event => {
          if (event.key === 'Escape') props.onCancel()
        },
      },
      h('input', {
        style: mini,
        placeholder: '使命',
        value: mission,
        onChange: event => setMission(event.target.value),
      }),
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
        h('select', { style: { ...mini, flex: '0 0 128px', colorScheme: 'light dark' }, value: minutes, onChange: event => setMinutes(event.target.value) },
          h('option', { value: STAY }, '时长：不变'),
          h('option', { value: '0' }, '再给 ∞'),
          h('option', { value: '30' }, '再给 30 分钟'),
          h('option', { value: '60' }, '再给 1 小时'),
          h('option', { value: '120' }, '再给 2 小时')),
        h('select', { style: { ...mini, flex: '0 0 116px', colorScheme: 'light dark' }, value: iterations, onChange: event => setIterations(event.target.value) },
          h('option', { value: STAY }, '轮数：不变'),
          h('option', { value: '0' }, '∞'),
          h('option', { value: '3' }, '3'),
          h('option', { value: '6' }, '6'),
          h('option', { value: '12' }, '12'),
          h('option', { value: '24' }, '24')),
        h('span', { style: { flex: '1 1 auto' } }),
        h('button', { type: 'button', style: { ...TEXT_BUTTON, height: '26px', padding: '0 8px', fontSize: '12px' }, onClick: props.onCancel }, '取消'),
        h('button', {
          type: 'button',
          style: {
            ...PRIMARY_BUTTON,
            height: '26px',
            padding: '0 10px',
            fontSize: '12px',
            opacity: canSave ? 1 : 0.4,
            cursor: canSave ? 'pointer' : 'default',
          },
          disabled: !canSave,
          title: dirty ? '保存修改' : '没有改动',
          onClick: () => { void submit() },
        }, pending ? '保存中…' : '保存')),
      error === null ? null : h('div', {
        style: { fontSize: '12px', lineHeight: '16px', color: 'var(--dsw-alias-state-error-primary)' },
      }, error))
    }


    /** Speak one instruction into the session as the user. */
    async function say(sessionId, text) {
      const binding = clientSessions?.binding?.(sessionId)
      if (binding === undefined) throw new Error('会话尚未就绪')
      const result = await binding.session.prompt([{ type: 'text', text }], 'queue')
      if (result !== null && typeof result === 'object' && result.ok === false) {
        throw new Error(result.error?.message ?? '发送失败')
      }
    }

    /** Speak one instruction into the session as the user. */
    async function say(sessionId, text) {
      const binding = clientSessions?.binding?.(sessionId)
      if (binding === undefined) throw new Error('会话尚未就绪')
      const result = await binding.session.prompt([{ type: 'text', text }], 'queue')
      if (result !== null && typeof result === 'object' && result.ok === false) {
        throw new Error(result.error?.message ?? '发送失败')
      }
    }

    /** Open the goal-loop tab in this Session's right Sidebar, if it is composed. */
    function openPanel(sessionId) {
      if (clientSidebarRight === undefined || sessionId === undefined) return
      try {
        clientSidebarRight.openTabIn(sessionId, PANEL_ID)
      } catch (error) {
        console.error('goal-loop: cannot open the right panel', error)
      }
    }

    /** Right-panel tab title. */
    function GoalLoopPanelTitle() {
      return h('span', { style: { fontSize: '12px', fontWeight: 500 } }, '目标循环')
    }

    /** Right-panel body: state the task, then discuss or start; status once a loop exists. */
    function GoalLoopPanel(props) {
      const status = useStatus(props.sessionId, 0)
      const [task, setTask] = React.useState('')
      const [sent, setSent] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [pending, setPending] = React.useState(false)
      const canSend = task.trim().length > 0 && !pending

      if (status === null) return h('div', { style: { padding: '12px', fontSize: '12px', opacity: 0.7 } }, '读取中…')

      if (status.active !== true) {
        async function send(mode) {
          if (!canSend) return
          setPending(true)
          setError(null)
          const subject = task.trim()
          const text = mode === 'discuss'
            ? `我想做：${subject}\n\n先用 plan 模式跟我把需求聊清楚：边界、验收方式、什么算完成。谈拢之后再由你创建 goal-loop 推进。`
            : `用 goal-loop 推进：${subject}\n\n如果目标或验收方式不清楚，先问我最关键的一个问题；清楚就直接由你创建 goal-loop。`
          try {
            await say(props.sessionId, text)
            setSent(mode)
          } catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure))
          } finally {
            setPending(false)
          }
        }

        return h('div', {
          style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '12px' },
        },
        h('div', { style: { fontSize: '13px', fontWeight: 600 } }, '要达成什么？'),
        h('textarea', {
          rows: 4,
          value: task,
          placeholder: '例如：把这个项目的测试补齐，直到 CI 全绿',
          onChange: event => { setTask(event.target.value); setSent(null) },
          style: {
            boxSizing: 'border-box',
            width: '100%',
            resize: 'vertical',
            padding: '8px 10px',
            borderRadius: 'var(--dsw-radius-sm, 6px)',
            border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)',
            color: 'var(--dsw-alias-label-primary)',
            font: 'inherit',
            fontSize: '13px',
            lineHeight: '20px',
            outline: 'none',
          },
        }),
        h('div', { style: { display: 'flex', gap: '8px' } },
          h('button', {
            type: 'button',
            style: { ...TEXT_BUTTON, flex: '1 1 auto', opacity: canSend ? 1 : 0.4, cursor: canSend ? 'pointer' : 'default' },
            disabled: !canSend,
            onClick: () => { void send('discuss') },
          }, '探讨需求'),
          h('button', {
            type: 'button',
            style: { ...PRIMARY_BUTTON, flex: '1 1 auto', opacity: canSend ? 1 : 0.4, cursor: canSend ? 'pointer' : 'default' },
            disabled: !canSend,
            onClick: () => { void send('start') },
          }, '直接开始')),
        error === null ? null : h('div', {
          style: { color: 'var(--dsw-alias-state-error-primary)' },
        }, error),
        h('div', {
          style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '18px' },
        }, sent === 'discuss'
          ? '已发到左侧对话——在那里聊，谈拢后由 agent 创建循环。'
          : sent === 'start'
            ? '已发到左侧对话——agent 会开始创建循环。'
            : '两个按钮都会把这句话发到左侧对话；循环只由 agent 创建。'))
      }

      const view = describe(status)
      const tone = toneOf(status)
      return h('div', {
        style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '12px' },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
        h(LoopGlyph, { color: TONE[tone] }),
        h('span', { style: { fontWeight: 600 } }, labelOf(status))),
      h('div', { style: { lineHeight: '18px' } }, view.text),
      view.detail === '' ? null : h('div', {
        style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: '18px' },
      }, view.detail),
      h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `任务：${status.mission}`))
    }

    /** Composer trigger that opens the right-panel tab. */
    function GoalLoopTrigger(props) {
      const [hovered, setHovered] = React.useState(false)
      return h('button', {
        type: 'button',
        title: '目标循环',
        'aria-label': '打开目标循环面板',
        onClick: () => openPanel(props.sessionId),
        onMouseEnter: () => setHovered(true),
        onMouseLeave: () => setHovered(false),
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
          background: hovered ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
          color: hovered ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
          cursor: 'pointer',
          flex: 'none',
        },
      }, h(LoopGlyph, { color: 'currentColor' }))
    }

    /** The dock card itself. */
    function GoalLoopDock(props) {
      const [tick, setTick] = React.useState(0)
      const [pending, setPending] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [handoff, setHandoff] = React.useState(false)
      const [editing, setEditing] = React.useState(false)
      const status = useStatus(props.sessionId, tick)

      // A new escalation starts collapsed; an answered one closes itself.
      const escalationAt = status !== null && status.active === true && status.goto !== null
        ? status.goto.reasonCode + '@' + String(status.iteration.index)
        : null
      React.useEffect(() => { setHandoff(false) }, [escalationAt])
      if (status === null || status.active !== true) return null

      const tone = toneOf(status)
      const detail = detailOf(status)
      const trailing = trailingOf(status)
      const canResume = status.status !== 'running' && status.status !== 'done'
      const canStop = status.status === 'running' || status.goto !== null
      const canClear = status.status !== 'running'
      const diagnostics = status.goal === null
        ? '无目标'
        : `目标 ${status.goal.phase}/${status.goal.activation} · ${status.goal.roundsStarted}/${status.goal.maxGoalRounds} 轮`
      const tip = [
        `任务：${status.mission}`,
        detail,
        diagnostics,
        `迭代 ${status.iteration.index}${status.iteration.total === 0 ? '' : `/${status.iteration.total}`}`,
        '详情：/goal-loop status',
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

      const canEdit = status.status !== 'done'
      const expanded = (handoff && status.goto !== null) || editing

      return h('div', { style: DOCK, 'data-goal-loop': status.loopId },
        h('div', {
          style: expanded
            ? { ...BAR, height: 'auto', flexDirection: 'column', alignItems: 'stretch', gap: '2px', padding: '6px 8px 8px 12px' }
            : BAR,
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', minHeight: '24px', width: '100%' } },
          h(LoopGlyph, { color: TONE[tone] }),
          h('span', { style: LABEL }, labelOf(status)),
          h('span', {
            style: error === null
              ? DETAIL
              : { ...DETAIL, fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' },
          }, error === null ? detail : error),
          trailing === null ? null : h('span', { style: TRAILING }, trailing),
          h('span', { style: ACTIONS },
            canEdit ? h(IconButton, {
              label: '编辑：使命 / 验收命令 / 时长 / 轮数',
              disabled: pending !== null,
              onClick: () => setEditing(value => !value),
            }, h(GearGlyph)) : null,
            status.goto === null ? null : h(IconButton, {
              label: '交入下一个目标',
              disabled: pending !== null,
              onClick: () => setHandoff(value => !value),
            }, h(PencilGlyph)),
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
            }, h(TrashGlyph)) : null)),
        editing
          ? h(EditForm, {
            sessionId: props.sessionId,
            status,
            onDone: () => { setEditing(false); setTick(value => value + 1) },
            onCancel: () => setEditing(false),
          })
          : handoff && status.goto !== null
            ? h(NextForm, {
              sessionId: props.sessionId,
              onDone: () => { setHandoff(false); setTick(value => value + 1) },
              onCancel: () => setHandoff(false),
            })
            : null))
    }

    return {
      inject: ['slots', 'sessions'],
      apply(ctx) {
        clientSessions = ctx.sessions
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'goal-loop-status',
          order: 15,
        }, GoalLoopDock))
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'goal-loop-start',
          order: 15,
        }, GoalLoopTrigger))

        // Reflect-provided services are not in the plain service directory:
        // they must be taken through an inject scope, as other client plugins do.
        if (typeof ctx.inject === 'function') {
          ctx.inject(['sidebarRightTabs'], scope => {
            const disposers = []
            try {
              disposers.push(scope.sidebarRightTabs.register({
                id: PANEL_ID,
                kind: PANEL_ID,
                title: () => '目标循环',
              }))
              disposers.push(scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
                name: 'sidebar.right.pane.tab',
                key: PANEL_ID,
              }, GoalLoopPanel)))
              disposers.push(scope.slots.inject('sidebar.right.pane.tab.title', () => scope.slots.register({
                name: 'sidebar.right.pane.tab.title',
                key: PANEL_ID,
              }, GoalLoopPanelTitle)))
            } catch (error) {
              console.error('goal-loop: cannot register the right-panel tab', error)
            }
            return () => {
              for (const dispose of disposers) dispose()
            }
          })
          ctx.inject(['sidebarRight'], scope => {
            clientSidebarRight = scope.sidebarRight
            return () => { clientSidebarRight = undefined }
          })
        }
      },
    }
  },
})
