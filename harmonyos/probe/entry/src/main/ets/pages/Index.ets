import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { pasteboard } from '@kit.BasicServicesKit';
import { webview } from '@kit.ArkWeb';
import probe from 'libdsh_probe.so';

interface ProbeStatus {
  state: string;
  stage: string;
  message: string;
  nativeReport: string;
  nodeStatus: string;
  log: string;
}

interface NodeStatus {
  url: string;
  report: Object;
}

// Accept only the exact server origin, not credentials, paths or lookalike hosts.
function localProbeUrl(value: string): string {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(value);
  if (match === null || match[0] !== value || Number(match[1]) > 65535) {
    return '';
  }
  return value;
}

@Entry
@Component
struct Index {
  @State message: string = '未验证';
  @State state: string = '未启动';
  @State stage: string = '未验证';
  @State rootPath: string = '';
  @State nativeReport: string = '未验证';
  @State nodeReport: string = '未验证';
  @State nativeLog: string = '';
  @State uiLog: string = '';
  @State pageUrl: string = '';
  @State webStatus: string = '未加载';
  @State starting: boolean = false;
  @State nodeRequested: boolean = false;
  @State stopRequested: boolean = false;
  @State copyStatus: string = '';
  @StorageLink('probeForeground') @Watch('foregroundChanged') foreground: boolean = true;
  private controller: webview.WebviewController = new webview.WebviewController();
  private pollTimer: number = -1;
  private visible: boolean = false;
  private lastPollError: string = '';

  aboutToAppear(): void {
    this.visible = true;
    this.startPolling();
  }

  onPageShow(): void {
    this.visible = true;
    this.startPolling();
  }

  onPageHide(): void {
    this.visible = false;
    this.clearPolling();
  }

  aboutToDisappear(): void {
    this.visible = false;
    this.clearPolling();
  }

  private foregroundChanged(): void {
    if (this.foreground) {
      this.startPolling();
    } else {
      this.clearPolling();
    }
  }

  private startPolling(): void {
    if (!this.visible || !this.foreground || this.pollTimer !== -1) {
      return;
    }
    this.refreshStatus();
    this.pollTimer = setInterval(() => this.refreshStatus(), 1000);
  }

  private clearPolling(): void {
    if (this.pollTimer !== -1) {
      clearInterval(this.pollTimer);
      this.pollTimer = -1;
    }
  }

  private appendLog(text: string): void {
    this.uiLog = `${this.uiLog}\n[${new Date().toISOString()}] ${text}`.trim();
  }

  private refreshStatus(): void {
    try {
      const status = JSON.parse(probe.getStatus()) as ProbeStatus;
      if (!status || typeof status.state !== 'string' || typeof status.stage !== 'string' ||
        typeof status.message !== 'string' || typeof status.nativeReport !== 'string' ||
        typeof status.nodeStatus !== 'string' || typeof status.log !== 'string') {
        throw new Error('getStatus 返回格式错误');
      }
      this.state = status.state;
      this.stage = status.stage;
      // An idle bridge is not evidence of any probe having passed.
      this.message = status.state === 'idle' ? '未验证' : status.message;
      if (status.nativeReport !== '') {
        this.nativeReport = status.nativeReport;
      }
      this.nativeLog = status.log;
      this.pageUrl = this.readNodeStatus(status.nodeStatus);
      this.lastPollError = '';
    } catch (error) {
      this.pageUrl = '';
      const detail = `状态读取失败：${error}`;
      this.message = detail;
      if (detail !== this.lastPollError) {
        this.appendLog(detail);
        this.lastPollError = detail;
      }
    }
  }

  private readNodeStatus(raw: string): string {
    if (raw === '') {
      this.nodeReport = '未就绪（未收到服务实写报告）';
      return '';
    }
    const status = JSON.parse(raw) as NodeStatus;
    if (!status || typeof status.url !== 'string' || status.report === null ||
      typeof status.report !== 'object') {
      throw new Error('nodeStatus 返回格式错误');
    }
    this.nodeReport = JSON.stringify(status.report, null, 2);
    const url = localProbeUrl(status.url);
    if (url === '') {
      throw new Error('拒绝非 http://127.0.0.1:端口 的页面地址');
    }
    // A late status snapshot after stop must not re-open the Web component.
    return this.stopRequested ? '' : url;
  }

  private async startProbe(): Promise<void> {
    if (this.starting || this.nodeRequested) {
      return;
    }
    this.starting = true;
    this.stopRequested = false;
    this.pageUrl = '';
    this.webStatus = '未加载';
    this.message = '准备独立验证目录';
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const root = `${context.filesDir}/probe-${Date.now()}`;
      // Non-recursive mkdir must fail on collision; never reuse an old probe root.
      fs.mkdirSync(root);
      this.rootPath = root;
      const script = `${root}/probe-server.cjs`;
      const bytes = await context.resourceManager.getRawFileContent('node-runtime/probe-server.cjs');
      if (bytes.byteLength === 0) {
        throw new Error('rawfile 探针脚本为空');
      }
      const file = fs.openSync(script, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY);
      try {
        let written = 0;
        while (written < bytes.byteLength) {
          const count = fs.writeSync(file.fd, bytes.slice(written).buffer);
          if (count <= 0) {
            throw new Error('写入探针脚本未取得进展');
          }
          written += count;
        }
      } finally {
        fs.closeSync(file);
      }
      this.nativeReport = probe.nativeProbe(root);
      this.appendLog(`nativeProbe：${this.nativeReport}`);
      // Embedded Node may be one-shot: do not promise restart in this process.
      this.nodeRequested = true;
      this.message = '已请求启动 Node；验证结果等待真实报告';
      this.appendLog(`startNode：${probe.startNode(root, script)}`);
      this.refreshStatus();
    } catch (error) {
      this.message = `启动失败：${error}`;
      this.appendLog(this.message);
    } finally {
      this.starting = false;
    }
  }

  private stopProbe(): void {
    this.stopRequested = true;
    this.pageUrl = '';
    this.webStatus = '已关闭页面；等待原生停止状态';
    try {
      this.appendLog(`stopNode：${probe.stopNode()}`);
      this.refreshStatus();
    } catch (error) {
      this.message = `停止请求失败：${error}`;
      this.appendLog(this.message);
    }
  }

  private async copyLog(): Promise<void> {
    const text = `DSH 原生运行时验证\n目录：${this.rootPath}\n状态：${this.state}\n阶段：${this.stage}\n` +
      `${this.message}\n原生报告：\n${this.nativeReport}\nNode 报告：\n${this.nodeReport}\n` +
      `ArkWeb：${this.webStatus}\n原生日志：\n${this.nativeLog}\nUI 日志：\n${this.uiLog}`;
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text));
      this.copyStatus = '日志已复制';
    } catch (error) {
      this.copyStatus = `复制失败：${error}`;
    }
  }

  build() {
    Column({ space: 10 }) {
      Text('DSH 原生运行时验证').fontSize(22).fontWeight(FontWeight.Bold)
      Text('独立应用私有目录 · API26 真机基线').fontSize(13)
      Text('实验性运行时：Node 致命断言可能退出本验证应用；不会覆盖现有酒馆。').fontSize(12)
      Row({ space: 8 }) {
        Button('启动验证')
          .enabled(!this.starting && !this.nodeRequested && (this.state === '未启动' || this.state === 'idle' || this.state === 'not-started'))
          .onClick(() => { this.startProbe(); })
        Button('停止')
          .enabled(!this.starting && (this.nodeRequested || (this.state !== '未启动' && this.state !== 'idle')))
          .onClick(() => { this.stopProbe(); })
        Button('复制日志').onClick(() => { this.copyLog(); })
      }
      Scroll() {
        Column({ space: 10 }) {
          Text(`状态：${this.state}\n阶段：${this.stage}\n${this.message}`).copyOption(CopyOptions.InApp)
          Text(`验证目录：${this.rootPath || '尚未创建'}`).copyOption(CopyOptions.InApp)
          Text('原生 pthread / 私有目录读写报告').fontWeight(FontWeight.Bold)
          Text(this.nativeReport).copyOption(CopyOptions.InApp)
          Text('Node / Worker / 文件 / HTTP / WebSocket 实写报告').fontWeight(FontWeight.Bold)
          Text(this.nodeReport).copyOption(CopyOptions.InApp)
          Text('Node 已启动 ≠ WebSocket 已通过；服务 echo-sent 仅代表已发送，接收与内容校验以本机页面为准。')
            .fontSize(13)
          Text(`ArkWeb：${this.webStatus}`).copyOption(CopyOptions.InApp)
          if (this.pageUrl !== '') {
            Text(this.pageUrl).copyOption(CopyOptions.InApp)
            Web({ src: this.pageUrl, controller: this.controller })
              .height(360)
              .javaScriptAccess(true)
              .fileAccess(false)
              .onlineImageAccess(false)
              .domStorageAccess(false)
              .onLoadIntercept((event) => {
                if (!event) {
                  return true;
                }
                // ArkWeb normalizes an origin navigation to an ending slash.
                return event.data.getRequestUrl() !== `${this.pageUrl}/` &&
                  event.data.getRequestUrl() !== this.pageUrl;
              })
              .onPageBegin(() => { this.webStatus = '正在加载真实本机页面（不是通过结论）'; })
              .onPageEnd(() => { this.webStatus = '页面加载结束；HTTP 与 WebSocket 验证请查看页面结果'; })
              .onErrorReceive((event) => {
                if (event) {
                  this.webStatus = `页面资源错误：${event.error.getErrorInfo()}`;
                  this.appendLog(this.webStatus);
                }
              })
          }
          Text('原生日志').fontWeight(FontWeight.Bold)
          Text(this.nativeLog || '暂无原生日志').copyOption(CopyOptions.InApp).fontSize(12)
          Text('UI 日志').fontWeight(FontWeight.Bold)
          Text(this.uiLog || '暂无 UI 日志').copyOption(CopyOptions.InApp).fontSize(12)
          Text(this.copyStatus).fontSize(13)
          Text('离开页面只停止轮询，不强制终止 Node。嵌入式 Node 停止后，重新验证可能需要重启应用。').fontSize(12)
        }.width('100%').alignItems(HorizontalAlign.Start)
      }.layoutWeight(1).width('100%')
    }.padding(16).width('100%').height('100%')
  }
}
