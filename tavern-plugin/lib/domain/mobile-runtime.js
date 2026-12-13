// 移动端（Android 原生 APK、Termux）运行环境检测。内存预算在手机上按更小的档位取值。
export function isMobileRuntime(env = process.env, platform = process.platform) {
  const harmonyMobile = (platform === 'openharmony' && env?.DSH_TAVERN_HARMONY_DEVICE !== '2in1') || env?.DSH_TAVERN_RUNTIME_HOST === 'harmonyos'
  return platform === 'android' || harmonyMobile || Boolean(env?.TERMUX_VERSION || env?.ANDROID_ROOT || env?.DSH_ANDROID_HOST)
}

/** 桌面与移动端各取一个值：移动端用 mobileValue。 */
export function mobileScaled(desktopValue, mobileValue, env = process.env, platform = process.platform) {
  return isMobileRuntime(env, platform) ? mobileValue : desktopValue
}
