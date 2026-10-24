import { UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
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

  onCreate(want: Want): void {
    const startedAt = systemDateTime.getUptime(systemDateTime.TimeType.STARTUP);
    AppStorage.setOrCreate<number>('harmonyAbilityStartedAt', startedAt);
    const verification = BuildProfile.DEBUG &&
      want.parameters?.['harmonyVerificationNamespace'] === 'reliability-v1';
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
    try {
      // Honor the phone rotation switch instead of forcing four-way sensor rotation.
      windowStage.getMainWindowSync().setPreferredOrientation(window.Orientation.AUTO_ROTATION_RESTRICTED);
    } catch (error) {
      // Older system images continue with the module's unspecified default.
    }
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
    if (this.watchdog !== -1) { clearTimeout(this.watchdog); }
    // Runtime operations are consumed on a later cold start, never a hot restart.
    AppStorage.setOrCreate<boolean>('probeForeground', false);
  }
}
