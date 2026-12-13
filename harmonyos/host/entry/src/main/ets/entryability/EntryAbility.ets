import { UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { fileIo as fs } from '@kit.CoreFileKit';
import { deviceInfo, systemDateTime } from '@kit.BasicServicesKit';
import BuildProfile from 'BuildProfile';
import probe from 'libdsh_probe.so';
import { HostBackgroundTask } from '../background/HostBackgroundTask';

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
  private deviceType: string = 'phone';
  private freeWindowMode: boolean = false;
  private readonly backgroundTask: HostBackgroundTask = new HostBackgroundTask();

  private resolveDeviceType(): string {
    try {
      const value = deviceInfo.deviceType;
      if (value === '2in1' || value === 'tablet' || value === 'phone') { return value; }
    } catch (error) { /* Fall back to phone when deviceInfo is unavailable. */ }
    return 'phone';
  }

  private detectFreeWindowMode(): boolean {
    if (this.deviceType === '2in1') { return true; }
    if (!this.mainWindow) { return false; }
    try {
      if (typeof this.mainWindow.isInFreeWindowMode === 'function' && this.mainWindow.isInFreeWindowMode()) {
        return true;
      }
    } catch (error) {}
    try {
      if (typeof this.mainWindow.getWindowStatus === 'function') {
        const status = this.mainWindow.getWindowStatus();
        if (status === window.WindowStatusType.FLOATING || status === window.WindowStatusType.SPLIT_SCREEN) {
          return true;
        }
      }
    } catch (error) {}
    return false;
  }

  private onAvoidAreaChanged = (event: window.AvoidAreaOptions): void => {
    if (event.type === window.AvoidAreaType.TYPE_KEYBOARD) {
      AppStorage.setOrCreate<boolean>('harmonyKeyboardVisible', event.area.bottomRect.height > 0);
    } else {
      this.updateSafeAreas();
    }
  };
  private onWindowSizeChanged = (): void => { this.updateSafeAreas(); };
  private onFreeWindowModeChanged = (isFree: boolean): void => {
    this.freeWindowMode = isFree || this.deviceType === '2in1';
    AppStorage.setOrCreate<boolean>('harmonyFreeWindowMode', this.freeWindowMode);
    this.updateSafeAreas();
  };
  private onWindowStatusChanged = (): void => {
    this.freeWindowMode = this.detectFreeWindowMode();
    AppStorage.setOrCreate<boolean>('harmonyFreeWindowMode', this.freeWindowMode);
    this.updateSafeAreas();
  };
  private onWindowWillClose = (): Promise<boolean> => {
    if (AppStorage.get<boolean>('harmonyBackupActive') === true) {
      AppStorage.setOrCreate<string>('harmonyCloseGuardNotice', '存档正在保存，请等待完成或先取消保存后再关闭窗口');
      return Promise.resolve(true);
    }
    return Promise.resolve(false);
  };

  private releaseWindowGeometry(): void {
    try { this.mainWindow?.off('avoidAreaChange', this.onAvoidAreaChanged); } catch (error) {}
    try { this.mainWindow?.off('windowSizeChange', this.onWindowSizeChanged); } catch (error) {}
    try { this.mainWindow?.off('freeWindowModeChange', this.onFreeWindowModeChanged); } catch (error) {}
    try { this.mainWindow?.off('windowStatusDidChange', this.onWindowStatusChanged); } catch (error) {}
    try { this.mainWindow?.off('windowWillClose', this.onWindowWillClose); } catch (error) {}
  }

  private updateSafeAreas(): void {
    if (!this.mainWindow) { return; }
    if (this.freeWindowMode) {
      AppStorage.setOrCreate<number>('harmonySafeTopPx', 0);
      AppStorage.setOrCreate<number>('harmonyGestureBottomPx', 0);
      AppStorage.setOrCreate<number>('harmonySafeBottomPx', 0);
      AppStorage.setOrCreate<number>('harmonySafeLeftPx', 0);
      AppStorage.setOrCreate<number>('harmonySafeRightPx', 0);
      AppStorage.setOrCreate<number>('harmonySideSystemLeftPx', 0);
      AppStorage.setOrCreate<number>('harmonySideSystemRightPx', 0);
      return;
    }
    try {
      const system = this.mainWindow.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const cutout = this.mainWindow.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
      const navigation = this.mainWindow.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      AppStorage.setOrCreate<number>('harmonySafeTopPx', Math.max(system.topRect.height, cutout.topRect.height, navigation.topRect.height));
      AppStorage.setOrCreate<number>('harmonyGestureBottomPx', Math.max(cutout.bottomRect.height, navigation.bottomRect.height));
      AppStorage.setOrCreate<number>('harmonySafeBottomPx', Math.max(system.bottomRect.height, cutout.bottomRect.height, navigation.bottomRect.height));
      AppStorage.setOrCreate<number>('harmonySafeLeftPx', Math.max(system.leftRect.width, cutout.leftRect.width, navigation.leftRect.width));
      AppStorage.setOrCreate<number>('harmonySafeRightPx', Math.max(system.rightRect.width, cutout.rightRect.width, navigation.rightRect.width));
      // The page body avoids only system bars and the navigation indicator on the sides. A phone rotated to
      // landscape moves the cutout to a side: reserving a whole column for it leaves a blank strip there.
      // harmonySafeLeftPx/RightPx above still include the cutout for the native panel.
      AppStorage.setOrCreate<number>('harmonySideSystemLeftPx', Math.max(system.leftRect.width, navigation.leftRect.width));
      AppStorage.setOrCreate<number>('harmonySideSystemRightPx', Math.max(system.rightRect.width, navigation.rightRect.width));
    } catch (error) {}
  }

  onCreate(want: Want): void {
    this.deviceType = this.resolveDeviceType();
    this.freeWindowMode = this.deviceType === '2in1';
    AppStorage.setOrCreate<string>('harmonyDeviceType', this.deviceType);
    AppStorage.setOrCreate<boolean>('harmonyFreeWindowMode', this.freeWindowMode);
    AppStorage.setOrCreate<boolean>('harmonyHostRunning', false);
    AppStorage.setOrCreate<boolean>('harmonyBackupActive', false);
    AppStorage.setOrCreate<string>('harmonyCloseGuardNotice', '');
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
      Math.max(0, 360000 - (systemDateTime.getUptime(systemDateTime.TimeType.STARTUP) - startedAt)));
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
    const remaining = 360000 - (systemDateTime.getUptime(systemDateTime.TimeType.STARTUP) - startedAt);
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
          budgetMs: 360000 }));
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
    this.freeWindowMode = this.detectFreeWindowMode();
    AppStorage.setOrCreate<boolean>('harmonyFreeWindowMode', this.freeWindowMode);
    if (this.deviceType === '2in1') {
      AppStorage.setOrCreate<string>('harmonyWindowOrientation', 'freeform');
      try { this.mainWindow.setWindowDecorVisible(true); } catch (error) {}
      try {
        this.mainWindow.setWindowLimits({
          minWidth: 420, minHeight: 560, pixelUnit: window.PixelUnit.VP
        }).catch(() => {});
      } catch (error) {}
    } else {
      try {
        this.mainWindow.setPreferredOrientation(window.Orientation.AUTO_ROTATION_RESTRICTED)
          .then(() => AppStorage.setOrCreate<string>('harmonyWindowOrientation', 'applied'))
          .catch(() => AppStorage.setOrCreate<string>('harmonyWindowOrientation', 'failed'));
        AppStorage.setOrCreate<string>('harmonyWindowOrientation', 'requested');
      } catch (error) {
        AppStorage.setOrCreate<string>('harmonyWindowOrientation', 'failed');
      }
    }
    try { this.mainWindow.on('avoidAreaChange', this.onAvoidAreaChanged); } catch (error) {}
    try { this.mainWindow.on('windowSizeChange', this.onWindowSizeChanged); } catch (error) {}
    try { this.mainWindow.on('freeWindowModeChange', this.onFreeWindowModeChanged); } catch (error) {}
    try { this.mainWindow.on('windowStatusDidChange', this.onWindowStatusChanged); } catch (error) {}
    if (this.deviceType === '2in1') {
      try { this.mainWindow.on('windowWillClose', this.onWindowWillClose); } catch (error) {}
    }
    if (!this.freeWindowMode) {
      try {
        this.mainWindow.setWindowLayoutFullScreen(true).then(() => this.updateSafeAreas()).catch(() => this.updateSafeAreas());
        this.updateSafeAreas();
      } catch (error) {}
    } else {
      this.updateSafeAreas();
    }
    try {
      this.mainWindow.setWindowBackgroundColor('#17191f');
      if (this.freeWindowMode) {
        try { this.mainWindow.setWindowContainerColor('#17191f', '#17191f'); } catch (error) {}
      } else {
        this.mainWindow.setWindowSystemBarProperties({
          statusBarColor: '#00000000', navigationBarColor: '#00000000',
          statusBarContentColor: '#ffffff', navigationBarContentColor: '#ffffff'
        }).catch(() => {});
      }
    } catch (error) {}
    windowStage.loadContent('pages/Index', (error) => {
      if (error.code) {
        hilog.error(0x0000, 'DSHProbe', '页面加载失败：%{public}s', JSON.stringify(error));
      }
    });
  }

  onWindowStageDestroy(): void {
    this.releaseWindowGeometry();
    this.mainWindow = undefined;
  }

  onForeground(): void {
    this.checkStartupDeadline();
    AppStorage.setOrCreate<boolean>('probeForeground', true);
    void this.backgroundTask.release(this.context);
  }

  onBackground(): void {
    AppStorage.setOrCreate<boolean>('probeForeground', false);
    const hostRunning = AppStorage.get<boolean>('harmonyHostRunning') === true;
    if (this.backgroundTask.shouldKeepRunning(this.deviceType, hostRunning)) {
      void this.backgroundTask.acquire(this.context);
    }
  }

  onDestroy(): void {
    this.releaseWindowGeometry();
    this.mainWindow = undefined;
    if (this.watchdog !== -1) { clearTimeout(this.watchdog); }
    void this.backgroundTask.release(this.context);
    AppStorage.setOrCreate<boolean>('harmonyHostRunning', false);
    AppStorage.setOrCreate<boolean>('harmonyBackupActive', false);
    AppStorage.setOrCreate<boolean>('probeForeground', false);
  }
}
