import { UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';

export default class EntryAbility extends UIAbility {
  onCreate(want: Want): void {
    const launchId = want.parameters?.['harmonyColdStartId'];
    AppStorage.setOrCreate<string>('harmonyColdStartId', typeof launchId === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(launchId) ? launchId : '');
    AppStorage.setOrCreate<boolean>('probeForeground', true);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (error) => {
      if (error.code) {
        hilog.error(0x0000, 'DSHProbe', '页面加载失败：%{public}s', JSON.stringify(error));
      }
    });
  }

  onForeground(): void {
    AppStorage.setOrCreate<boolean>('probeForeground', true);
  }

  onBackground(): void {
    AppStorage.setOrCreate<boolean>('probeForeground', false);
  }

  onDestroy(): void {
    // Only release UI polling. The explicit stop button owns stopNode().
    AppStorage.setOrCreate<boolean>('probeForeground', false);
  }
}
