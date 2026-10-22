import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { webview } from '@kit.ArkWeb';
import probe from 'libdsh_probe.so';

interface BridgeStatus {
  state: string;
  stage: string;
  message: string;
  nativeReport: string;
  nodeStatus: string;
}

interface HostReport {
  status?: string;
  stage?: string;
  error?: string;
  entryUrl?: string;
  entryOrigin?: string;
  networkSelfCheck?: object;
  authentication?: object;
}

@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  @State rootPath: string = '';
  @State hostReport: string = '未运行';
  @State nodeState: string = '未启动';
  @State uiLog: string = '';
  @State entryUrl: string = '';
  @State entryOrigin: string = '';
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
    this.uiLog = (this.uiLog + '\n[' + new Date().toISOString() + '] ' + this.redacted(text)).trim().slice(-16000);
    if (this.rootPath !== '') {
      try {
        const file = fs.openSync(this.rootPath + '/ui.log', fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
        try { fs.writeSync(file.fd, this.uiLog); } finally { fs.closeSync(file); }
      } catch (error) {
        // Diagnostics never interrupt the host.
      }
    }
  }

  private redacted(text: string): string {
    return text.replace(/token=[^&\s]+/g, 'token=<redacted>');
  }

  private async copyReport(): Promise<void> {
    const text = this.redacted('DSH HarmonyOS Host\nroot=' + this.rootPath +
      '\nnode=' + this.nodeState + '\nreport=' + this.hostReport + '\nentry=' + this.entryUrl +
      '\nuiLog=' + this.uiLog);
    try {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      await pasteboard.getSystemPasteboard().setData(data);
      this.copyStatus = '已复制（token 已脱敏）';
    } catch (error) {
      this.copyStatus = '复制失败：' + error;
    }
  }

  private refreshNodeStatus(): void {
    try {
      const status = JSON.parse(probe.getStatus()) as BridgeStatus;
      this.nodeState = status.state + ' / ' + status.stage;
      if (status.nodeStatus !== '') {
        const report = JSON.parse(status.nodeStatus) as HostReport;
        this.hostReport = this.redacted(JSON.stringify(report, null, 2));
        if (report.status === 'passed' && report.entryUrl !== undefined && report.entryUrl !== '' &&
            report.entryOrigin !== undefined && report.entryOrigin !== '' && this.entryUrl === '') {
          this.entryUrl = report.entryUrl;
          this.entryOrigin = report.entryOrigin;
          this.append('authenticated DSH entry is ready');
          this.clearPolling();
        }
      }
    } catch (error) {
      this.nodeState = '状态读取失败：' + error;
    }
  }

  private async extractRawFile(context: common.UIAbilityContext, rawPath: string, destination: string): Promise<void> {
    const bytes = await context.resourceManager.getRawFileContent(rawPath);
    if (bytes.byteLength === 0) {
      throw new Error('rawfile is empty: ' + rawPath);
    }
    const destinationDirectory = destination.substring(0, destination.lastIndexOf('/'));
    if (!fs.accessSync(destinationDirectory)) {
      fs.mkdirSync(destinationDirectory, true);
    }
    const file = fs.openSync(destination, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY);
    try {
      let written = 0;
      while (written < bytes.byteLength) {
        const count = fs.writeSync(file.fd, bytes.slice(written).buffer);
        if (count <= 0) {
          throw new Error('rawfile write made no progress: ' + rawPath);
        }
        written += count;
      }
    } finally {
      fs.closeSync(file);
    }
  }

  private async startHost(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    this.clearPolling();
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const root = context.filesDir + '/host-' + Date.now();
      fs.mkdirSync(root);
      this.rootPath = root;
      const files: Array<[string, string]> = [
        ['node-runtime/boot-server.cjs', root + '/boot-server.cjs'],
        ['node-runtime/jitless/index.js', root + '/jitless/index.js'],
        ['node-runtime/jitless/http-lazy-undici.js', root + '/jitless/http-lazy-undici.js'],
        ['node-runtime/jitless/fetch-shim.js', root + '/jitless/fetch-shim.js'],
        ['node-runtime/jitless/selfcheck.js', root + '/jitless/selfcheck.js']
      ];
      for (const entry of files) {
        await this.extractRawFile(context, entry[0], entry[1]);
      }
      probe.startNode(root, root + '/boot-server.cjs');
      this.refreshNodeStatus();
      this.pollTimer = setInterval(() => this.refreshNodeStatus(), 1000);
      this.append('Node host boot requested');
    } catch (error) {
      this.append('host failed: ' + error);
    } finally {
      this.running = false;
    }
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      if (this.entryUrl === '') {
        Column({ space: 10 }) {
          Text('DSH HarmonyOS Host').fontSize(22).fontWeight(FontWeight.Bold)
          Text('P2：内嵌 Node 进程内启动 DSH 宿主').fontSize(13)
          Text('需要 files/dsh-runtime 预置依赖树；不读取桌面酒馆数据。').fontSize(12)
          Row({ space: 8 }) {
            Button('启动 DSH 宿主').enabled(!this.running).onClick(() => {
              this.startHost();
            })
            Button('复制状态').onClick(() => {
              this.copyReport();
            })
          }
          Text('目录：' + (this.rootPath === '' ? '尚未创建' : this.rootPath)).fontSize(12)
          Text('Node：' + this.nodeState).fontSize(13)
          Text('启动阶段报告').fontWeight(FontWeight.Bold)
          Scroll() {
            Text(this.hostReport).fontSize(12).copyOption(CopyOptions.InApp)
          }
          .height(220)
          .width('100%')
          Text('UI 日志').fontWeight(FontWeight.Bold)
          Text(this.uiLog === '' ? '暂无' : this.uiLog).fontSize(12).copyOption(CopyOptions.InApp)
          Text(this.copyStatus).fontSize(12)
        }
        .padding(16)
        .width('100%')
        .height('100%')
        .alignItems(HorizontalAlign.Start)
      } else {
        Web({ src: this.entryUrl, controller: this.controller, renderMode: RenderMode.SYNC_RENDER })
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .databaseAccess(true)
          .fileAccess(false)
          .enableAutoFill(false)
          .onLoadIntercept((event: OnLoadInterceptEvent): boolean => {
            const url: string = event.data.getRequestUrl();
            const websocketOrigin = this.entryOrigin.replace('http://', 'ws://');
            const allowed = url === 'about:blank' || url === this.entryOrigin ||
              url.startsWith(this.entryOrigin + '/') || url.startsWith(this.entryOrigin + '?') ||
              url.startsWith(websocketOrigin + '/');
            if (!allowed) { this.append('已阻止非本机导航：' + url); }
            return !allowed;
          })
          .onConsole((event: OnConsoleEvent): boolean => {
            const message = event.message.getMessage();
            if (event.message.getMessageLevel() === MessageLevel.Error || message.includes('[connection]') || message.includes('transport failure') || message.includes('api gateway')) {
              this.append('web-console: ' + message.slice(0, 2000));
            }
            return false;
          })
          .onErrorReceive((event: OnErrorReceiveEvent): void => {
            this.append('网页资源失败：' + event.request.getRequestUrl() + ' ' + event.error.getErrorInfo());
          })
          .onPageEnd((): void => {
            try {
              this.controller.clearHistory();
            } catch (error) {
              // History may not exist yet during startup.
            }
          })
      }
    }
    .width('100%')
    .height('100%')
  }
}
