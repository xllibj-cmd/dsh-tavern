import { common, wantAgent } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import probe from 'libdsh_probe.so';

interface GateStatus {
  state: string;
  stage: string;
  message: string;
  nativeReport: string;
  nodeStatus: string;
  log: string;
}

@Entry
@Component
struct Index {
  @State rootPath: string = '';
  @State childReport: string = '未运行';
  @State nodeReport: string = '未运行';
  @State nodeState: string = '未启动';
  @State backgroundReport: string = '未运行';
  @State uiLog: string = '';
  @State running: boolean = false;
  @State copyStatus: string = '';
  private pollTimer: number = -1;

  aboutToDisappear(): void {
    this.clearPolling();
  }

  private clearPolling(): void {
    if (this.pollTimer !== -1) {
      clearInterval(this.pollTimer);
      this.pollTimer = -1;
    }
  }

  private append(text: string): void {
    this.uiLog = (this.uiLog + '\n[' + new Date().toISOString() + '] ' + text).trim();
  }

  private async copyReport(): Promise<void> {
    const text = 'DSH HarmonyOS P1 gate\nroot=' + this.rootPath +
      '\nchild=' + this.childReport + '\nnode=' + this.nodeReport +
      '\nbackground=' + this.backgroundReport + '\nuiLog=' + this.uiLog;
    try {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      await pasteboard.getSystemPasteboard().setData(data);
      this.copyStatus = '已复制';
    } catch (error) {
      this.copyStatus = '复制失败：' + error;
    }
  }

  private refreshNodeStatus(): void {
    try {
      const status = JSON.parse(probe.getStatus()) as GateStatus;
      this.nodeState = status.state + ' / ' + status.stage;
      if (status.nodeStatus !== '') {
        this.nodeReport = status.nodeStatus;
      }
    } catch (error) {
      this.nodeState = '状态读取失败：' + error;
    }
  }

  private async runBackgroundGate(context: common.UIAbilityContext): Promise<string> {
    const result: Record<string, string | number | boolean> = {};
    let started = false;
    try {
      result.stage = 'want-agent';
      const info: wantAgent.WantAgentInfo = {
        wants: [{
          bundleName: 'io.github.flizzywine.dshtavern.gateprobe',
          abilityName: 'EntryAbility'
        }],
        operationType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      };
      const agent = await wantAgent.getWantAgent(info);
      const request = new backgroundTaskManager.ContinuousTaskRequest();
      request.backgroundTaskModes = [backgroundTaskManager.BackgroundTaskMode.MODE_DATA_TRANSFER];
      request.wantAgent = agent;
      result.stage = 'mode-support';
      result.dataTransferSupported = request.isModeSupported();
      if (request.isModeSupported()) {
        result.stage = 'start';
        await backgroundTaskManager.startBackgroundRunning(
          context, backgroundTaskManager.BackgroundMode.DATA_TRANSFER, agent);
        started = true;
        result.stage = 'enumerate';
        const tasks = await backgroundTaskManager.getAllContinuousTasks(context, false);
        result.registeredTaskCount = tasks.length;
        result.stage = 'observe';
        await new Promise<void>(resolve => setTimeout(resolve, 5000));
      }
      result.status = 'passed';
    } catch (error) {
      result.status = 'failed';
      result.error = String(error);
    } finally {
      if (started) {
        try {
          await backgroundTaskManager.stopBackgroundRunning(context);
          result.stopped = true;
        } catch (error) {
          result.stopError = String(error);
        }
      }
    }
    return JSON.stringify(result, null, 2);
  }

  private async startGates(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    this.clearPolling();
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const root = context.filesDir + '/gate-' + Date.now();
      fs.mkdirSync(root);
      this.rootPath = root;
      const script = root + '/probe-server.cjs';
      const bytes = await context.resourceManager.getRawFileContent('node-runtime/probe-server.cjs');
      if (bytes.byteLength === 0) {
        throw new Error('rawfile gate script is empty');
      }
      const file = fs.openSync(script, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY);
      try {
        let written = 0;
        while (written < bytes.byteLength) {
          const count = fs.writeSync(file.fd, bytes.slice(written).buffer);
          if (count <= 0) {
            throw new Error('gate script write made no progress');
          }
          written += count;
        }
      } finally {
        fs.closeSync(file);
      }

      this.childReport = probe.childProbe(root);
      this.append('child gate finished');
      this.backgroundReport = await this.runBackgroundGate(context);
      this.append('background gate finished');

      probe.startNode(root, script);
      this.refreshNodeStatus();
      this.pollTimer = setInterval(() => this.refreshNodeStatus(), 1000);
      this.append('Node HTTPS gate requested');
    } catch (error) {
      this.append('gate failed: ' + error);
    } finally {
      this.running = false;
    }
  }

  build() {
    Column({ space: 10 }) {
      Text('DSH HarmonyOS P1 Gate').fontSize(22).fontWeight(FontWeight.Bold)
      Text('HTTPS 流式 · 原生子进程/FD · 后台资格').fontSize(13)
      Text('本探针不读取酒馆数据，不填写模型密钥。').fontSize(12)
      Row({ space: 8 }) {
        Button('运行 P1 验证').enabled(!this.running).onClick(() => {
          this.startGates();
        })
        Button('复制报告').onClick(() => {
          this.copyReport();
        })
      }
      Text('目录：' + (this.rootPath === '' ? '尚未创建' : this.rootPath)).fontSize(12)
      Text('Node：' + this.nodeState).fontSize(13)
      Text('原生子进程 / inherited FD').fontWeight(FontWeight.Bold)
      Text(this.childReport).fontSize(12).copyOption(CopyOptions.InApp)
      Text('后台任务资格').fontWeight(FontWeight.Bold)
      Text(this.backgroundReport).fontSize(12).copyOption(CopyOptions.InApp)
      Text('HTTPS 流式读取报告').fontWeight(FontWeight.Bold)
      Text(this.nodeReport).fontSize(12).copyOption(CopyOptions.InApp)
      Text('UI 日志').fontWeight(FontWeight.Bold)
      Text(this.uiLog === '' ? '暂无' : this.uiLog).fontSize(12).copyOption(CopyOptions.InApp)
      Text(this.copyStatus).fontSize(12)
    }
    .padding(16)
    .width('100%')
    .height('100%')
    .alignItems(HorizontalAlign.Start)
  }
}
