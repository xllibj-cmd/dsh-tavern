import { isDeepStrictEqual } from 'node:util'
import { clearFailedTurnSurface, planFailedTurnSurface } from './rollback-surface.js'
import { sessionEvents } from './session-events.js'

/** Project a durable interrupted-turn cleanup. False leaves ordinary story
 * projection to the caller; successful cleanup is acknowledged only after flush. */
export async function projectDialogueCleanup({ session, chat, record, flush }) {
  const turns = record?.result?.clearedIncompleteTurns
  if (turns === undefined || Array.isArray(turns) && turns.length === 0) return false
  if (!Array.isArray(turns) || turns.some(turn => !Number.isSafeInteger(turn) || turn < 1)) throw new Error('无效的持久回合清理目标')
  const table = chat?.dialogueCommands?.entries
  const receipt = table && Object.hasOwn(table, record.requestId) ? table[record.requestId] : null
  if (!chat || chat.id !== record.target?.chatId || chat.sessionId !== session?.id || record.sessionId !== session.id ||
      record.kind !== 'rollbackTurn' || receipt?.kind !== record.kind || receipt.requestId !== record.requestId ||
      !['committed','projecting'].includes(receipt.status) ||
      !isDeepStrictEqual(receipt.result?.clearedIncompleteTurns, turns)) throw new Error('清理目标与持久对话回执不匹配')
  // Validate every target before mutating any native node. The receipt alone is
  // not permission to remove an arbitrary turn from this Session.
  if (!Array.isArray(chat.suppressedDshTurns) || turns.some(turn => !chat.suppressedDshTurns.includes(turn))) throw new Error('清理目标尚未在当前存档中隐藏')
  const targets = [...new Set(turns)]
  for (const turn of targets) clearFailedTurnSurface({ session, turn })
  function verify() {
    for (const turn of targets) {
      if (planFailedTurnSurface({ events: sessionEvents(session), nodes: session.surface?.nodes, turn }) !== null) throw new Error('原生失败回合仍有残留，清理尚未完成')
    }
  }
  verify()
  await flush(session)
  verify()
  return true
}
