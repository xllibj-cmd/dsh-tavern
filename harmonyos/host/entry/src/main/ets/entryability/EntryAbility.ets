import { UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { fileIo as fs } from '@kit.CoreFileKit';
import { systemDateTime } from '@kit.BasicServicesKit';
import BuildProfile from 'BuildProfile';
import probe from 'libdsh_probe.so';

interface StartupMetrics {
  timing?: StartupTiming;
}

interface StartupTiming {
  frontendReady?: boolean;
}

export default class EntryAbility extends UIAbility {
  private watchdog: number = -1;
  private watchdogFinished: boolean = false;
  private mainWindow: window.Window | undefined;

  private onAvoidAreaChanged = (event: window.AvoidAreaOptions): void => {
    if (event.type === window.AvoidAreaType.TYPE_KEYBOARD) {
      AppStorage.setOrCreate<boolean>('harmonyKeyboardVisible', event.area.bottomRect.height > 0);
    } else {
      this.updateSafeAreas();
    }
  };
  private onWindowSizeChanged = (): void => { this.updateSafeAreas(); };

  private releaseWindowGeometry(): void {
    try { this.mainWindow?.off('avoidAreaChange', this.onAvoidAreaChanged); } catch (error) { /* Window may already be destroyed. */ }
    try { this.mainWindow?.off('windowSizeChange', this.onWindowSizeChanged); } catch (error) { /* Window may already be destroyed. */ }
  }

  private updateSafeAreas(): void {
    if (!this.mainWindow) { return; }
    try {
      const system = this.mainWindow.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const cutout = this.mainWindow.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
      const navigation = this.mainWindow.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      AppStorage.setOrCreate<number>('harmonySafeTopPx', Math.max(system.topRect.height, cutout.topRect.height, navigation.topRect.height));
      AppStorage.setOrCreate<number>('harmonyGestureBottomPx', Math.max(cutout.bottomRect.height, navigation.bottomRect.height));
      AppStorage.setOrCreate<number>('harmonySafeBottomPx', Math.max(system.bottomRect.height, cutout.bottomRect.height, navigation.bottomRect.height));
      AppStorage.setOrCreate<number>('harmonySafeLeftPx', Math.max(system.leftRect.width, cutout.leftRect.width, navigation.leftRect.width));
      AppStorage.setOrCreate<number>('harmonySafeRightPx', Math.max(system.rightRect.width, cutout.rightRect.width, navigation.rightRect.width));
    } catch (error) { /* Keep the previous safe areas rather than inventing bar sizes. */ }
  }

  onCreate(want: Want): void {
    AppStorage.setOrCreate<boolean>('harmonyKeyboardVisible', false);
    const startedAt = systemDateTime.getUptime(systemDateTime.TimeType.STARTUP);
    AppStorage.setOrCreate<number>('harmonyAbilityStartedAt', startedAt);
    const verification = BuildProfile.DEBUG &&
      want.parameters?.['harmonyVerificationNamespace'] === 'reliability-v1';
    // Local USB DevTools only for the fixed DEBUG acceptance home. Never
    // enable inspection of the normal phone library or expose a TCP port.
    try { webview.WebviewController.setWebDebuggingAccess(verification); }
    catch { hilog.warn(0x0000, 'DSHHost', 'Verification Web debugging unavailable'); }
    AppStorage.setOrCreate<string>('harmonyVerificationFault', verification &&
      want.parameters?.['harmonyVerificationFault'] === 'block-startup-js' ? 'block-startup-js' : '');
    // Only this fixed DEBUG namespace is accepted; never consume a Want path.
    const parent = this.context.filesDir + (verification ? '/reliability-verification-v1' : '');
    const root = parent + '/host-' + Date.now();
    fs.mkdirSync(root, true);
    AppStorage.setOrCreate<string>('harmonyFilesRoot', parent);
    AppStorage.setOrCreate<string>('harmonyHostRoot', root);
    AppStorage.setOrCreate<boolean>('harmonyHostAttempted', false);
    AppStorage.setOrCreate<string>('harmonyPreparationError', '');
    AppStorage.setOrCreate<boolean>('harmonyStartupTimedOut', false);
    AppStorage.setOrCreate<boolean>('harmonyFrontendReady', false);
    this.watchdog = setTimeout(() => this.checkStartupDeadline(),
      Math.max(0, 180000 - (systemDateTime.getUptime(systemDateTime.TimeType.STARTUP) - startedAt)));
    const launchId = want.parameters?.['harmonyColdStartId'];
    AppStorage.setOrCreate<string>('harmonyColdStartId', typeof launchId === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(launchId) ? launchId : '');
    AppStorage.setOrCreate<boolean>('probeForeground', true);
  }

  private checkStartupDeadline(): void {
    if (this.watchdog !== -1) { clearTimeout(this.watchdog); }
    if (this.watchdogFinished) { return; }
    if (AppStorage.get<boolean>('harmonyFrontendReady')) { this.watchdogFinished = true; return; }
    const root = AppStorage.get<string>('harmonyHostRoot') || '';
    try {
      // The page can be hidden/unmounted: readiness is still observable here.
      const metrics = JSON.parse(fs.readTextSync(root + '/boot-metrics.json')) as StartupMetrics;
      if (metrics.timing?.frontendReady === true) { this.watchdogFinished = true; return; }
    } catch (error) { /* Missing/partial metrics are not readiness. */ }
    const startedAt = AppStorage.get<number>('harmonyAbilityStartedAt') || 0;
    const remaining = 180000 - (systemDateTime.getUptime(systemDateTime.TimeType.STARTUP) - startedAt);
    if (remaining > 0) {
      this.watchdog = setTimeout(() => this.checkStartupDeadline(), remaining);
      return;
    }
    AppStorage.setOrCreate<boolean>('harmonyStartupTimedOut', true);
    try {
      const temporary = root + '/startup-timeout.json.tmp';
      const file = fs.openSync(temporary, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        fs.writeSync(file.fd, JSON.stringify({ schema: 1, errorCode: 'STARTUP_TIMEOUT',
          elapsedMs: Math.max(0, systemDateTime.getUptime(systemDateTime.TimeType.STARTUP) - startedAt),
          budgetMs: 180000 }));
        fs.fsyncSync(file.fd);
      } finally { fs.closeSync(file); }
      fs.renameSync(temporary, root + '/startup-timeout.json');
    } catch (error) {
      // Never stop before publishing the receipt needed by the next cold boot.
      this.watchdog = setTimeout(() => this.checkStartupDeadline(), 1000);
      return;
    }
    this.watchdogFinished = true;
    probe.stopNode();
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    this.releaseWindowGeometry();
    this.mainWindow = windowStage.getMainWindowSync();
    // Rotation is independent of optional styling and must not be skipped when
    // an early-window styling call throws on a particular system image.
    try {
      this.mainWindow.setPreferredOrientation(window.Orientation.AUTO_ROTATION_RESTRICTED)
        .then(() => AppStorage.setOrCreate<string>('harmonyWindowOrientation', 'applied'))
        .catch(() => AppStorage.setOrCreate<string>('harmonyWindowOrientation', 'failed'));
      AppStorage.setOrCreate<string>('harmonyWindowOrientation', 'requested');
    } catch (error) {
      AppStorage.setOrCreate<string>('harmonyWindowOrientation', 'failed');
    }
    try { this.mainWindow.on('avoidAreaChange', this.onAvoidAreaChanged); } catch (error) { /* Styling is optional. */ }
    try { this.mainWindow.on('windowSizeChange', this.onWindowSizeChanged); } catch (error) { /* Styling is optional. */ }
    try {
      this.mainWindow.setWindowLayoutFullScreen(true).then(() => this.updateSafeAreas()).catch(() => this.updateSafeAreas());
      this.updateSafeAreas();
    } catch (error) { /* Styling must not block rotation or loading the page. */ }
    // The WebView paints the image once across the full window. Bars only
    // supply system icons; safe areas are consumed by inner content / diagnostics.
    try {
      this.mainWindow.setWindowBackgroundColor('#17191f');
      this.mainWindow.setWindowSystemBarProperties({
        statusBarColor: '#00000000', navigationBarColor: '#00000000',
        statusBarContentColor: '#ffffff', navigationBarContentColor: '#ffffff'
      }).catch(() => {});
    } catch (error) { /* Retain the default system bars if unsupported. */ }
    windowStage.loadContent('pages/Index', (error) => {
      if (error.code) {
        hilog.error(0x0000, 'DSHProbe', '页面加载失败：%{public}s', JSON.stringify(error));
      }
    });
  }

  onForeground(): void {
    this.checkStartupDeadline();
    AppStorage.setOrCreate<boolean>('probeForeground', true);
  }

  onBackground(): void {
    AppStorage.setOrCreate<boolean>('probeForeground', false);
  }

  onDestroy(): void {
    this.releaseWindowGeometry();
    this.mainWindow = undefined;
    if (this.watchdog !== -1) { clearTimeout(this.watchdog); }
    // Runtime operations are consumed on a later cold start, never a hot restart.
    AppStorage.setOrCreate<boolean>('probeForeground', false);
  }
}
