// Presentation only: never rewrite node keys, turn numbers, seqs or Session state.
export function selectMobileChatWindow(order, enabled) {
 return enabled && order.length > 40 ? order.slice(-40) : order
}
export function mobileChatWindowNavigation(items, order, enabled) {
 if (!enabled) return items
 const keys=new Set(order)
 return items.filter(item=>item.anchor.kind==='loaded' && keys.has(item.anchor.key))
}
