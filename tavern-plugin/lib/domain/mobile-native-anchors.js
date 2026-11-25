// Projected Chat anchors must point to matching events in the *retained*
// native history, not just valid integers in the source's full log.
export function mobileNativeTurnIndex(events) {
  let turn = 0
  return events.map(event => {
    if (event.type === 'turn/start') turn = event.data.turn
    return turn
  })
}

export function checkMobileNativeAnchors(chat, events, turns) {
  const anchors = chat.messages.filter(message => message.nativeAnchor)
  if (anchors.length === 0) return true
  turns ??= mobileNativeTurnIndex(events)
  return anchors.every(message => {
    const anchor = message.nativeAnchor, input = events[anchor.input], reply = events[anchor.reply]
    const mapped = chat.regeneratedDshTurns?.[String(message.turn)]
    return message.role === 'assistant' && [message.turn, mapped].includes(anchor.turn) && anchor.input < anchor.reply &&
      input?.type === 'user/message' && (input.data.turn ?? turns[anchor.input]) === anchor.turn &&
      reply?.type === 'assistant/message' && reply.data.turn === anchor.turn
  })
}
