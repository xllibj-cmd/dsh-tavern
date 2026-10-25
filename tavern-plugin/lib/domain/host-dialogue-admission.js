// Phone-only instance adapter. Runs before the native Controller creates a user
// message/queues a followup, not at the later Agent request/model hook.
export function installDialogueAdmission(controller, admit) {
  if (!controller || typeof controller.prompt !== 'function' || typeof admit !== 'function') throw new Error('手机宿主缺少前台输入准入接口')
  const original = controller.prompt
  const descriptor = Object.getOwnPropertyDescriptor(controller, 'prompt')
  if (descriptor && descriptor.configurable === false) throw new Error('手机宿主输入准入接口不可安装')
  async function prompt(request, ...rest) {
    return admit(request?.sessionId, () => Reflect.apply(original, this, [request, ...rest]))
  }
  Object.defineProperty(controller, 'prompt', { value: prompt, writable: true, configurable: true })
  return () => {
    // Cordis wraps service method reads. Inspect the installed own descriptor,
    // not its contextual proxy function, when deciding whether we still own it.
    if (Object.getOwnPropertyDescriptor(controller, 'prompt')?.value !== prompt) throw new Error('手机宿主输入准入接口已改变，拒绝覆盖')
    if (descriptor) Object.defineProperty(controller, 'prompt', descriptor)
    else delete controller.prompt
  }
}
