import { common, wantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';

export class HostBackgroundTask {
  private wanted: boolean = false;
  private active: boolean = false;
  private generation: number = 0;

  isActive(): boolean {
    return this.active;
  }

  shouldKeepRunning(deviceType: string, hostRunning: boolean): boolean {
    return deviceType !== '2in1' && hostRunning;
  }

  async acquire(context: common.UIAbilityContext): Promise<boolean> {
    if (this.active && this.wanted) {
      return true;
    }
    const gen = ++this.generation;
    this.wanted = true;
    try {
      const bundleName = context.abilityInfo?.bundleName || 'io.github.flizzywine.dshtavern.host';
      const abilityName = context.abilityInfo?.name || 'EntryAbility';
      const info: wantAgent.WantAgentInfo = {
        wants: [{ bundleName, abilityName }],
        operationType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      const agent = await wantAgent.getWantAgent(info);
      if (!this.wanted || gen !== this.generation) {
        return false;
      }
      let supported = true;
      try {
        const request = new backgroundTaskManager.ContinuousTaskRequest();
        request.backgroundTaskModes = [backgroundTaskManager.BackgroundTaskMode.MODE_DATA_TRANSFER];
        request.wantAgent = agent;
        supported = request.isModeSupported();
      } catch (modeError) {
        supported = true;
      }
      if (!supported) {
        return false;
      }
      await backgroundTaskManager.startBackgroundRunning(
        context,
        backgroundTaskManager.BackgroundMode.DATA_TRANSFER,
        agent
      );
      if (!this.wanted || gen !== this.generation) {
        try {
          await backgroundTaskManager.stopBackgroundRunning(context);
        } catch (rollbackError) {}
        this.active = false;
        return false;
      }
      this.active = true;
      return true;
    } catch (error) {
      this.active = false;
      return false;
    }
  }

  async release(context: common.UIAbilityContext): Promise<void> {
    this.wanted = false;
    this.generation++;
    if (!this.active) {
      return;
    }
    this.active = false;
    try {
      await backgroundTaskManager.stopBackgroundRunning(context);
    } catch (error) {}
  }
}