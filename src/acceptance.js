/**
 * Judge whether an acceptance command can actually report failure.
 *
 * A check whose exit status is produced by the last stage of a pipeline always
 * looks healthy: `node --test ... | tail -20` exits 0 even when every test fails.
 * Such a command is allowed — it may be deliberate — but it must never be
 * presented as proof of success without a warning.
 *
 * @module dsh-goal-loop/acceptance
 */

/** Stages that turn a failing producer into a successful pipeline. */
const MASKING_STAGE = /\|\s*(?:tail|head|grep|egrep|fgrep|wc|cat|cut|sed|awk|sort|uniq|tr)\b/u

/** Suffixes that force a zero exit status regardless of what came before. */
const FORCED_SUCCESS = [/\|\|\s*true\b/u, /;\s*true\s*$/u, /&&\s*true\s*$/u]

/**
 * Assess one recorded acceptance.
 * @param {{kind?: string, command?: string}|null} acceptance - recorded acceptance.
 * @returns {{masked: boolean, reasons: string[]}} the verdict.
 */
export function assessAcceptance(acceptance) {
  if (acceptance === null || acceptance === undefined || acceptance.kind !== 'command') {
    return { masked: false, reasons: [] }
  }
  const command = typeof acceptance.command === 'string' ? acceptance.command : ''
  const reasons = []
  if (MASKING_STAGE.test(command)) reasons.push('管道会把失败变成成功退出')
  if (FORCED_SUCCESS.some(pattern => pattern.test(command))) reasons.push('强行把退出码改成 0')
  return { masked: reasons.length > 0, reasons }
}
