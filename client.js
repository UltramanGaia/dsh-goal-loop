/**
 * goal-loop Web status strip, browser half.
 *
 * Renders one compact dock row above the composer for the conversation's
 * session. It reads the flag state through the authenticated
 * `/goal-loop/status` JSON route every few seconds; the dock slot supplies
 * `sessionId`, so no RPC plumbing or projection unit is involved.
 */
window.__ModuleLoader__.load({
  id: 'dsh-goal-loop',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const POLL_MS = 3000
    const MAX_QUESTION = 110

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

    /** Poll the host route for one session. */
    function useStatus(sessionId) {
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
      }, [sessionId])
      return status
    }

    /** One-line summary plus the fuller explanation in the tooltip. */
    function describe(status) {
      const iteration = `第 ${status.iteration.index}/${status.iteration.total} 轮`
      if (status.goto !== null) {
        return {
          tone: 'attention',
          text: `需要你：${status.goto.reasonCode}`,
          detail: `${iteration} · ${status.goto.question}`,
        }
      }
      if (status.status === 'running') {
        const goal = status.goal === null
          ? '当前无目标'
          : `目标 ${status.goal.phase}/${status.goal.activation} ${status.goal.roundsStarted}/${status.goal.maxGoalRounds}`
        const lease = remaining(status)
        return {
          tone: 'running',
          text: `${iteration} · ${goal}`,
          detail: [lease, status.iteration.current === null ? null : status.iteration.current.objective]
            .filter(Boolean)
            .join(' · '),
        }
      }
      if (status.status === 'done') {
        return { tone: 'done', text: '任务已达成', detail: status.stop === null ? '' : status.stop.message }
      }
      if (status.status === 'expired') {
        return { tone: 'idle', text: '授权到期', detail: status.stop === null ? '' : status.stop.message }
      }
      return {
        tone: 'idle',
        text: status.stop === null ? '已暂停' : `已暂停：${status.stop.reasonCode}`,
        detail: status.stop === null ? '' : status.stop.message,
      }
    }

    const TONE = {
      running: '#2f7d63',
      attention: '#c9820a',
      done: '#3b6fd4',
      idle: '#8b93a1',
    }

    /** The dock row itself. */
    function GoalLoopBar(props) {
      const status = useStatus(props.sessionId)
      if (status === null || status.active !== true) return null
      const view = describe(status)
      const dot = TONE[view.tone] ?? TONE.idle
      const tip = [
        `任务：${status.mission}`,
        `${view.text}${view.detail === '' ? '' : ` — ${view.detail}`}`,
        status.goto === null
          ? '全部命令：/goal-loop status'
          : '下一步：/goal-loop status　　继续：/goal-loop resume',
      ].join('\n')

      return h('div', {
        'data-goal-loop': status.loopId,
        title: tip,
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          padding: '4px 10px',
          margin: '0 0 6px',
          borderRadius: '8px',
          border: `1px solid ${dot}33`,
          background: `${dot}0f`,
          fontSize: '12px',
          lineHeight: '18px',
          color: 'inherit',
          userSelect: 'none',
        },
      },
      h('span', {
        'aria-hidden': true,
        style: {
          width: '7px',
          height: '7px',
          borderRadius: '50%',
          background: dot,
          flex: '0 0 auto',
        },
      }),
      h('span', { style: { fontWeight: 600, flex: '0 0 auto' } }, '目标循环'),
      h('span', { style: { opacity: 0.78, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, view.text),
      h('span', { style: { opacity: 0.55, flex: '0 0 auto', maxWidth: '45%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, clip(view.detail, MAX_QUESTION)))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'goal-loop-status',
          order: 20,
        }, GoalLoopBar))
      },
    }
  },
})
