import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker, hash, storageStatistics } from '@kit.CoreFileKit';
import { pasteboard, systemDateTime } from '@kit.BasicServicesKit';
import { inputMethod } from '@kit.IMEKit';
import { util } from '@kit.ArkTS';
import { webview } from '@kit.ArkWeb';
import { window } from '@kit.ArkUI';
import probe from 'libdsh_probe.so';
import BuildProfile from 'BuildProfile';
import { MobileSaveWriter } from '../backup/MobileSaveWriter';

interface PreparationFailure {
  code?: number;
  message?: string;
}

interface BridgeStatus {
  state: string;
  nodeStatus: string;
  versions?: NativeVersions;
}

interface HostReport {
  status?: string;
  entryUrl?: string;
  entryOrigin?: string;
}

interface HostTiming {
  bootId?: string;
  frontendReady?: boolean;
  frontendReadyMs?: number;
}

interface NativeVersions {
  node?: string;
  v8?: string;
  uv?: string;
}

interface RuntimeInstallSummary {
  phase?: string;
  currentRuntimeDirectory?: string;
  previousRuntimeDirectory?: string;
  candidateRuntimeDirectory?: string;
  errorCode?: string;
  files?: number;
  bytes?: number;
  totalFiles?: number;
  totalBytes?: number;
  verifyMs?: number;
}

interface BootMetrics {
  runtimeInstall?: RuntimeInstallSummary;
  timing?: HostTiming;
}

interface RuntimePayloadArchive {
  bytes?: number;
  sha256?: string;
}

interface RuntimePayloadManifest {
  archive?: RuntimePayloadArchive;
}

interface StorageEntry {
  name: string;
  bytes: number;
  files: number;
  truncated?: boolean;
}

interface StorageScanNode {
  path: string;
  depth: number;
}

interface RuntimeManifestSize {
  bytes?: number;
  files?: number;
}

interface InstallDescriptorInfo {
  runtimeDirectory?: string;
  payloadSha256?: string | null;
}

interface InstallStateFile {
  schema?: number;
  phase?: string;
  errorCode?: string;
  hostDirectory?: string;
  current?: InstallDescriptorInfo | null;
  previous?: InstallDescriptorInfo | null;
  candidate?: InstallDescriptorInfo | null;
  unverifiableLegacyRuntimeDirectory?: string;
  unverifiablePreviousRuntimeDirectory?: string;
}

interface HostDirRecord {
  name: string;
  ts: number;
}

@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private backupWriter: MobileSaveWriter = new MobileSaveWriter();
  @State backupStatus: string = '';
  @State backupActive: boolean = false;
  private backupOperation: number = 0;
  private finishImport: ((uris: string[]) => void) | undefined;
  @State rootPath: string = '';
  @State hostReport: string = '未运行';
  @State bottomLayoutReport: string = '';
  @State storageReport: string = '';
  @State storageScanning: boolean = false;
  @State storageCleaning: boolean = false;
  @State confirmLegacyHomeClean: boolean = false;
  private confirmLegacyHomeTimer: number = -1;
  private pageDisappeared: boolean = false;
  @State nodeState: string = '未启动';
  @State uiLog: string = '';
  @State entryUrl: string = '';
  @State entryOrigin: string = '';
  @State running: boolean = false;
  @State copyStatus: string = '';
  @State showNativeStatus: boolean = true;
  @State hostBackground: string = '#17191f';
  @State systemIconColor: string = '#ffffff';
  private themeReadPending: boolean = false;
  private lastThemeRead: number = 0;
  private themeActive: boolean = false;
  private themeGeneration: number = 0;
  private hostThemeApplied: boolean = false;
  @State safeTop: number = 0;
  @State safeBottom: number = 0;
  @State safeLeft: number = 0;
  @State safeRight: number = 0;
  @StorageLink('probeForeground') @Watch('onForegroundChanged') isForeground: boolean = true;
  @StorageLink('harmonyDeviceType') @Watch('refreshSafeInsets') deviceType: string = 'phone';
  @StorageLink('harmonyFreeWindowMode') @Watch('refreshSafeInsets') freeWindowMode: boolean = false;
  @StorageLink('harmonyCloseGuardNotice') @Watch('onCloseGuardNotice') closeGuardNotice: string = '';
  @StorageLink('harmonySafeTopPx') @Watch('refreshSafeInsets') safeTopPx: number = 0;
  @StorageLink('harmonyKeyboardVisible') @Watch('refreshSafeInsets') keyboardVisible: boolean = false;
  @StorageLink('harmonyGestureBottomPx') @Watch('refreshSafeInsets') gestureBottomPx: number = -1;
  @StorageLink('harmonySafeBottomPx') @Watch('refreshSafeInsets') safeBottomPx: number = 0;
  @StorageLink('harmonySafeLeftPx') @Watch('refreshSafeInsets') safeLeftPx: number = 0;
  @StorageLink('harmonySafeRightPx') @Watch('refreshSafeInsets') safeRightPx: number = 0;
  @StorageLink('harmonySideSystemLeftPx') @Watch('refreshSafeInsets') sideSystemLeftPx: number = 0;
  @StorageLink('harmonySideSystemRightPx') @Watch('refreshSafeInsets') sideSystemRightPx: number = 0;
  private nativeStatusAutoCollapsed: boolean = false;
  @State nativeVersions: NativeVersions = {};
  @State runtimeInstall: RuntimeInstallSummary = {};
  private pollTimer: number = -1;
  private pollIntervalMs: number = 0;
  private lastInsetsSignature: string = '';
  private payloadCopyActive: boolean = false;
  private copyBytes: number = 0;
  private lastProgressBytes: number = 0;
  private copyFiles: number = 0;
  private copyTotalBytes: number = 0;

  aboutToAppear(): void {
    this.pageDisappeared = false;
    this.themeActive = true;
    this.themeGeneration++;
    try {
      webview.WebviewController.initializeWebEngine();
    } catch (error) {}
    const previous = AppStorage.get<string>('harmonyHostRoot') || '';
    if (previous !== '' && AppStorage.get<boolean>('harmonyHostAttempted')) {
      this.rootPath = previous;
      this.refreshNodeStatus();
      this.schedulePolling(this.desiredPollInterval());
    } else {
      this.startHost();
    }
  }

  aboutToDisappear(): void {
    this.pageDisappeared = true;
    if (this.confirmLegacyHomeTimer !== -1) {
      clearTimeout(this.confirmLegacyHomeTimer);
      this.confirmLegacyHomeTimer = -1;
    }
    this.finishImport?.([]);
    this.backupWriter.cancel();
    this.themeActive = false;
    this.themeGeneration++;
    this.themeReadPending = false;
    this.lastInsetsSignature = '';
    this.clearPolling();
  }

  private clearPolling(): void {
    if (this.pollTimer !== -1) {
      clearInterval(this.pollTimer);
      this.pollTimer = -1;
    }
    this.pollIntervalMs = 0;
  }

  private desiredPollInterval(): number {
    if (this.entryUrl === '') { return 100; }
    return this.showNativeStatus ? 1000 : 5000;
  }

  private schedulePolling(intervalMs: number): void {
    if (!this.isForeground || this.nodeState === 'stopped' || this.nodeState === 'failed') {
      this.clearPolling();
      return;
    }
    if (this.pollTimer !== -1 && this.pollIntervalMs === intervalMs) { return; }
    this.clearPolling();
    this.pollIntervalMs = intervalMs;
    this.pollTimer = setInterval(() => this.refreshNodeStatus(), intervalMs);
  }

  private onCloseGuardNotice(): void {
    const notice = AppStorage.get<string>('harmonyCloseGuardNotice') || this.closeGuardNotice;
    if (notice !== '') {
      this.backupStatus = notice;
      AppStorage.setOrCreate<string>('harmonyCloseGuardNotice', '');
    }
  }

  private describeRuntimeError(code: string): string {
    if (code === '') { return ''; }
    if (code === 'WEB_ORIGIN_PORT_IN_USE' || code.startsWith('WEB_ORIGIN_PORT_')) {
      return '本地回环端口被占用，请关闭冲突程序后重新打开应用。';
    }
    if (code === 'STARTUP_TIMEOUT') {
      return '启动超时（360 秒），请重新打开应用或点击“下次启动重试”。';
    }
    if (code === 'RUNTIME_HOST_INCOMPATIBLE') {
      return '内置运行时版本与当前宿主不匹配，请重新安装对应版本的安装包。';
    }
    if (code === 'RUNTIME_INSTALL_SPACE_INSUFFICIENT') {
      return '设备可用存储空间不足，请清理空间后重新打开应用。';
    }
    if (code === 'RUNTIME_PAYLOAD_CACHE_INVALID' || code === 'RUNTIME_PAYLOAD_MANIFEST_INVALID') {
      return '内置运行时校验未通过，请重新安装安装包后重试。';
    }
    if (code === 'PROFILE_BUNDLES_SKIPPED') {
      return '酒馆核心组件未完整加载，请点击“下次启动重试”或重新安装安装包。';
    }
    if (code === 'RUNTIME_INSTALL_BLOCKED_AFTER_FAILURE') {
      return '上次启动未完成初始化，请点击“下次启动重试”或覆盖安装新版安装包。';
    }
    if (code === 'HOST_READINESS_CLIENT_MISSING') {
      return '宿主前端就绪插件未加载，请重新安装对应版本的安装包。';
    }
    return '';
  }

  private onForegroundChanged(): void {
    if (!this.isForeground) {
      this.clearPolling();
      return;
    }
    if (this.rootPath !== '' && this.nodeState !== 'stopped' && this.nodeState !== 'failed') {
      this.refreshNodeStatus();
      this.schedulePolling(this.desiredPollInterval());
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
    // Clipboard contract: no bridge blob, authenticated URL, arbitrary error or log.
    const text = JSON.stringify({ versions: this.nativeVersions, runtimeInstall: this.runtimeInstall }, null, 2);
    try {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      await pasteboard.getSystemPasteboard().setData(data);
      this.copyStatus = '已复制安全版本与安装摘要';
    } catch (error) {
      this.copyStatus = '复制失败';
    }
  }

  private requestOperation(action: 'retry' | 'rollback'): void {
    const parent = AppStorage.get<string>('harmonyFilesRoot') || '';
    if (parent === '') { this.copyStatus = '安装目录尚未就绪'; return; }
    const temporary = parent + '/.dsh-runtime-operation-' + util.generateRandomUUID() + '.tmp';
    try {
      const file = fs.openSync(temporary, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        fs.writeSync(file.fd, JSON.stringify({ schema: 1, action: action, id: util.generateRandomUUID() }));
        fs.fsyncSync(file.fd);
      } finally { fs.closeSync(file); }
      fs.renameSync(temporary, parent + '/dsh-runtime-operation.json');
      this.copyStatus = '请求已保存，将在下次冷启动执行；请关闭后重新打开应用';
    } catch (error) {
      this.copyStatus = '操作请求保存失败';
    } finally {
      try { if (fs.accessSync(temporary)) { fs.unlinkSync(temporary); } } catch (cleanupError) {}
    }
  }

  private async chooseImport(event: OnShowFileSelectorEvent): Promise<void> {
    const deliver = (uris: string[]): void => {
      try { event.result.handleFileList(uris); }
      catch (error) { /* ArkWeb may already have destroyed the requesting page. */ }
    };
    if (this.finishImport !== undefined) {
      deliver([]);
      return;
    }
    const finish = (uris: string[]): void => {
      if (this.finishImport !== finish) { return; }
      this.finishImport = undefined;
      deliver(uris);
    };
    this.finishImport = finish;
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext | undefined;
      if (!context) { finish([]); return; }
      const accepted = event.fileSelector.getAcceptType()
        .map(value => value.trim().toLowerCase())
        .filter(value => value !== '' && value !== '*/*');
      const wantsJson = accepted.some(value => value === '.json' || value === '.jsonl' || value === 'application/json');
      const wantsPng = accepted.some(value => value === '.png' || value === 'image/png');
      const wantsCommonImage = accepted.some(value => value === 'image/*' || value === '.jpg' || value === '.jpeg'
        || value === '.webp' || value === '.gif' || value === '.bmp' || value === 'image/jpeg'
        || value === 'image/webp' || value === 'image/gif' || value === 'image/bmp');
      const wantsAudio = accepted.some(value => value === 'audio/*' || value === '.mp3' || value === '.wav'
        || value === '.ogg' || value === '.m4a' || value === '.flac' || value === '.opus' || value.startsWith('audio/'));
      const wantsVideo = accepted.some(value => value === 'video/*' || value === '.mp4' || value === '.webm' || value.startsWith('video/'));
      const wantsFont = accepted.some(value => value === '.ttf' || value === '.otf' || value === '.woff' || value === '.woff2');
      const wantsSave = accepted.some(value => value === '.dshsave');
      const wantsTransfer = accepted.some(value => value === '.dshtransfer');
      const wantsZip = accepted.some(value => value === '.zip' || value === 'application/zip');
      const wantsCharx = accepted.some(value => value === '.charx');
      const wantsCardArchive = accepted.some(value => value === '.dshcard');
      const wantsEpub = accepted.some(value => value === '.epub' || value === 'application/epub+zip');
      const wantsText = accepted.length > 0 && accepted.every(value =>
        value === '.txt' || value === '.md' || value === '.epub' || value === '.css'
        || value === 'text/plain' || value === 'text/markdown' || value === 'text/css' || value === 'application/epub+zip');
      const suffixFilters: Array<string> = [];
      if (wantsText) {
        suffixFilters.push(wantsEpub ? '剧本与文本素材|.txt,.md,.epub' : '文本与样式素材|.txt,.md,.css');
      } else if (wantsTransfer) {
        suffixFilters.push('数据迁移包|.dshtransfer,.zip,.bin');
      } else if (wantsSave && !wantsJson && !wantsPng) {
        suffixFilters.push(wantsZip ? 'DSH存档|.dshsave,.zip' : 'DSH可恢复存档|.dshsave');
      } else if ((wantsCardArchive || wantsCharx) && (wantsJson || wantsPng)) {
        // 与网页的 accept 保持一致：声明了 ZIP 的入口（导入人物卡）才放行 .zip，更新人物卡不放行。
        suffixFilters.push(wantsZip ? '人物卡|.json,.png,.charx,.dshcard,.zip' : '人物卡|.json,.png,.charx,.dshcard');
      } else if (wantsCardArchive && !wantsJson && !wantsPng) {
        suffixFilters.push('DSH人物卡包|.dshcard');
      } else if (wantsCharx && !wantsJson && !wantsPng) {
        suffixFilters.push('CHARX 人物卡|.charx');
      } else if (wantsJson && wantsPng) {
        // 只放行 accept 里声明过的后缀。
        suffixFilters.push('角色卡或世界书|.json,.png');
      } else if (wantsJson) {
        suffixFilters.push('JSON 数据或记录|.json,.jsonl');
      } else if (wantsZip) {
        suffixFilters.push('压缩包或扩展|.zip,.dshcard,.dshsave');
      } else if (wantsAudio) {
        suffixFilters.push('音频素材|.mp3,.wav,.ogg,.m4a,.flac,.opus');
      } else if (wantsVideo) {
        suffixFilters.push('视频素材|.mp4,.webm');
      } else if (wantsFont) {
        suffixFilters.push('字体文件|.ttf,.otf,.woff,.woff2');
      } else if (wantsCommonImage) {
        suffixFilters.push('图片|.png,.jpg,.jpeg,.webp,.gif,.bmp');
      } else if (wantsPng) {
        suffixFilters.push('PNG 图片|.png');
      }
      let maxSelect = 1;
      try {
        if (event.fileSelector.getMode() === FileSelectorMode.FileOpenMultipleMode) { maxSelect = 20; }
      } catch (modeError) {}
      const options: picker.DocumentSelectOptions = suffixFilters.length > 0
        ? { fileSuffixFilters: suffixFilters, maxSelectNumber: maxSelect }
        : { maxSelectNumber: maxSelect };
      const chooser = new picker.DocumentViewPicker(context);
      const uris = await chooser.select(options);
      finish(uris.slice(0, maxSelect));
    } catch (error) {
      if (this.finishImport === finish) {
        finish([]);
        this.append('文件选择取消或未完成');
      }
    }
  }

  private safeCode(value: string | undefined): string {
    return value !== undefined && /^[A-Z0-9_]{0,80}$/.test(value) ? value : '';
  }

  private safeDirectory(value: string | undefined): string {
    return value !== undefined && /^dsh-(?:runtime|runtime-perf-v[0-9]+|tavern-runtime-(?:device|v[0-9]+(?:-[a-f0-9]{8,16})?(?:-repair-[a-f0-9]{8})?))$/.test(value) ? value : '';
  }

  private safeNumber(value: number | undefined): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  }

  private refreshInstallMetrics(): void {
    // Native timeout is authoritative even if a blocked/stopped Node thread
    // leaves an older, syntactically valid boot-metrics receipt behind.
    if (AppStorage.get<boolean>('harmonyStartupTimedOut')) {
      this.showNativeStatus = true;
      AppStorage.setOrCreate<boolean>('harmonyFrontendReady', false);
      this.entryUrl = '';
      this.entryOrigin = '';
      const previous = this.runtimeInstall;
      this.runtimeInstall = {
        phase: 'failed', errorCode: 'STARTUP_TIMEOUT',
        currentRuntimeDirectory: previous.currentRuntimeDirectory,
        previousRuntimeDirectory: previous.previousRuntimeDirectory,
        candidateRuntimeDirectory: previous.candidateRuntimeDirectory,
        files: previous.files, bytes: previous.bytes,
        totalFiles: previous.totalFiles, totalBytes: previous.totalBytes,
        verifyMs: previous.verifyMs
      };
      this.hostReport = JSON.stringify(this.runtimeInstall, null, 2);
      return;
    }
    if (this.payloadCopyActive) { return; }
    try {
      const metrics = JSON.parse(fs.readTextSync(this.rootPath + '/boot-metrics.json')) as BootMetrics;
      const value = metrics.runtimeInstall;
      this.runtimeInstall = {
        phase: value?.phase !== undefined && /^[a-z-]{1,48}$/.test(value.phase) ? value.phase : 'pending',
        currentRuntimeDirectory: this.safeDirectory(value?.currentRuntimeDirectory),
        previousRuntimeDirectory: this.safeDirectory(value?.previousRuntimeDirectory),
        candidateRuntimeDirectory: this.safeDirectory(value?.candidateRuntimeDirectory),
        errorCode: this.safeCode(value?.errorCode),
        files: this.safeNumber(value?.files), bytes: this.safeNumber(value?.bytes),
        totalFiles: this.safeNumber(value?.totalFiles), totalBytes: this.safeNumber(value?.totalBytes),
        verifyMs: this.safeNumber(value?.verifyMs)
      };
      if (metrics.timing?.frontendReady === true) {
        AppStorage.setOrCreate<boolean>('harmonyFrontendReady', true);
      }
    } catch (error) {
      const code = AppStorage.get<boolean>('harmonyStartupTimedOut') ? 'STARTUP_TIMEOUT' :
        (AppStorage.get<string>('harmonyPreparationError') || '');
      this.runtimeInstall = { phase: code === '' ? 'pending' : 'failed', errorCode: code };
    }
    this.hostReport = JSON.stringify(this.runtimeInstall, null, 2);
  }

  private safeVersion(value: string | undefined): string {
    return value !== undefined && /^[a-zA-Z0-9.+_-]{1,80}$/.test(value) ? value : 'unknown';
  }

  private async applyHostTheme(value: string, generation: number = this.themeGeneration): Promise<void> {
    if (!this.themeActive || generation !== this.themeGeneration) { return; }
    const color = value.replace(/^"|"$/g, '').toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(color)) { return; }
    if (this.hostThemeApplied && color === this.hostBackground) { return; }
    const luminance = 0.299 * parseInt(color.slice(1, 3), 16) +
      0.587 * parseInt(color.slice(3, 5), 16) + 0.114 * parseInt(color.slice(5, 7), 16);
    this.hostBackground = color;
    this.systemIconColor = luminance >= 150 ? '#000000' : '#ffffff';
    this.hostThemeApplied = true;
    try {
      const main = await window.getLastWindow(this.getUIContext().getHostContext() as common.UIAbilityContext);
      if (!this.themeActive || generation !== this.themeGeneration) { return; }
      main.setWindowBackgroundColor(color);
      if (this.freeWindowMode) {
        try { main.setWindowContainerColor(color, color); } catch (containerError) {}
      } else {
        await main.setWindowSystemBarProperties({ statusBarColor: '#00000000', navigationBarColor: '#00000000',
          statusBarContentColor: this.systemIconColor, navigationBarContentColor: this.systemIconColor });
      }
    } catch (error) {}
  }

  private refreshPageTheme(): void {
    const throttleMs = this.hostThemeApplied ? 5000 : 2000;
    if (!this.themeActive || !this.isForeground || this.entryUrl === '' || this.themeReadPending || Date.now() - this.lastThemeRead < throttleMs) { return; }
    const generation = this.themeGeneration;
    this.lastThemeRead = Date.now();
    this.themeReadPending = true;
    const script = `(() => {
      if (!document.body) return '';
      const root = getComputedStyle(document.documentElement);
      const probe = document.createElement('span');
      probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none';
      probe.style.color = root.getPropertyValue('--dsw-alias-bg-base').trim() || getComputedStyle(document.body).backgroundColor;
      document.body.appendChild(probe);
      const rgb = getComputedStyle(probe).color.match(/[0-9.]+/g);
      probe.remove();
      if (!rgb || rgb.length < 3 || (rgb.length > 3 && Number(rgb[3]) === 0)) return '';
      return '#' + rgb.slice(0, 3).map(n => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0')).join('');
    })()`;
    try {
      this.controller.runJavaScript(script).then(value => this.applyHostTheme(value, generation))
        .catch(() => {}).finally(() => { if (generation === this.themeGeneration) { this.themeReadPending = false; } });
    } catch (error) { this.themeReadPending = false; }
  }

  private refreshSafeInsets(force: boolean = false): void {
    try {
      const convert = (key: string): number => {
        const pixels = AppStorage.get<number>(key) || 0;
        return Number.isFinite(pixels) && pixels >= 0 ? this.getUIContext().px2vp(pixels) : 0;
      };
      this.safeTop = convert('harmonySafeTopPx');
      this.safeBottom = convert('harmonySafeBottomPx');
      this.safeLeft = convert('harmonySafeLeftPx');
      this.safeRight = convert('harmonySafeRightPx');
      this.publishSafeInsets(force);
    } catch (error) { /* Keep the last known insets until the window is available. */ }
  }

  private publishSafeInsets(force: boolean = false): void {
    if (!this.themeActive || this.entryOrigin === '' || this.entryUrl === '') { return; }
    const device = AppStorage.get<string>('harmonyDeviceType') || this.deviceType;
    const normalizedDevice = device === '2in1' || device === 'tablet' ? device : 'phone';
    const isFree = AppStorage.get<boolean>('harmonyFreeWindowMode') === true || this.freeWindowMode;
    const edgeToEdge = !isFree ? 'true' : 'false';
    // Left and right carry system bars only: a side cutout must not push the whole page inward (blank strip in landscape).
    const values = isFree ? [0, 0, 0, 0]
      : [this.safeTop, this.safeBottom, this.getUIContext().px2vp(this.sideSystemLeftPx), this.getUIContext().px2vp(this.sideSystemRightPx)]
        .map(value => Number.isFinite(value) && value >= 0 ? Math.min(value, 1000) : 0);
    const gesture = isFree ? 0 : (this.gestureBottomPx >= 0 ? Math.min(values[1], this.getUIContext().px2vp(this.gestureBottomPx)) : values[1]);
    const gestureValue = Number.isFinite(gesture) && gesture >= 0 ? gesture : values[1];
    const keyboard = this.keyboardVisible ? 'shown' : 'hidden';
    const signature = values.join(',') + '|' + gestureValue + '|' + keyboard + '|' + normalizedDevice + '|' + edgeToEdge;
    if (!force && signature === this.lastInsetsSignature) { return; }
    this.lastInsetsSignature = signature;
    const script = `(() => {
      const values = [${values.join(',')}];
      const root = document.documentElement;
      ['top','bottom','left','right'].forEach((edge,index) => {
        const next = values[index] + 'px';
        if (root.style.getPropertyValue('--dsh-host-safe-' + edge) !== next)
          root.style.setProperty('--dsh-host-safe-' + edge, next);
      });
      const nextGesture = '${gestureValue}px';
      if (root.style.getPropertyValue('--dsh-host-gesture-bottom') !== nextGesture)
        root.style.setProperty('--dsh-host-gesture-bottom', nextGesture);
      if (root.getAttribute('data-dsh-host-keyboard') !== '${keyboard}')
        root.setAttribute('data-dsh-host-keyboard', '${keyboard}');
      if (root.getAttribute('data-dsh-host-device') !== '${normalizedDevice}')
        root.setAttribute('data-dsh-host-device', '${normalizedDevice}');
      if (root.getAttribute('data-dsh-host-edge-to-edge') !== '${edgeToEdge}')
        root.setAttribute('data-dsh-host-edge-to-edge', '${edgeToEdge}');
    })()`;
    try { this.controller.runJavaScript(script).catch(() => {}); }
    catch (error) { /* A not-yet-mounted page retries at page end / inset update. */ }
  }

  private async measureBottomLayout(): Promise<void> {
    if (!this.themeActive || this.entryOrigin === '' || this.entryUrl === '') { return; }
    // Fixed layout measurement: no text, DOM markup, URL, or user data crosses the bridge.
    const script = `(() => {
      const px = value => { const n = parseFloat(value); return Number.isFinite(n) ? Math.round(n) : 0; };
      const box = selector => {
        const el = document.querySelector(selector);
        if (!el) return -1;
        const rect = el.getBoundingClientRect();
        return rect.height > 0 ? Math.round(rect.bottom) : -1;
      };
      const viewport = window.visualViewport;
      const root = getComputedStyle(document.documentElement);
      const seat = document.querySelector('[data-composer-seat]');
      const frame = document.querySelector('.pI_x6G_frame, [data-mobile-nav="frame"], [data-slot="root"] > [class*="_frame"]');
      const center = document.querySelector('[class*="_centerCol"]');
      const frameRect = frame ? frame.getBoundingClientRect() : null;
      const centerRect = center ? center.getBoundingClientRect() : null;
      const width = document.documentElement.clientWidth || window.innerWidth;
      let envLeft = 0, envRight = 0, envBottom = 0;
      if (document.body) {
        const probe = document.createElement('div');
        probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding-left:env(safe-area-inset-left,0px);padding-right:env(safe-area-inset-right,0px);padding-bottom:env(safe-area-inset-bottom,0px)';
        document.body.appendChild(probe);
        const style = getComputedStyle(probe);
        envLeft = px(style.paddingLeft); envRight = px(style.paddingRight); envBottom = px(style.paddingBottom);
        probe.remove();
      }
      const keyboard = document.documentElement.getAttribute('data-dsh-host-keyboard');
      return [
        Math.round(window.innerHeight), Math.round(viewport ? viewport.height + viewport.offsetTop : window.innerHeight),
        px(root.getPropertyValue('--dsh-host-gesture-bottom')),
        box('.pI_x6G_frame, [data-slot="root"] > [class*="_frame"]'), box('[data-phase="active"]'), box('[data-conversation-scroll]'),
        box('[data-composer-seat]'), box('[data-composer-card]'), box('[data-composer-stats]'),
        px(root.getPropertyValue('--dsh-keyboard-inset')),
        seat ? px(getComputedStyle(seat).paddingBottom) : -1,
        frame ? px(getComputedStyle(frame).paddingBottom) : -1,
        keyboard === 'shown' ? 1 : keyboard === 'hidden' ? 0 : -1,
        Math.round(width), Math.round(viewport ? viewport.width + viewport.offsetLeft : width),
        frameRect && frameRect.width > 0 ? Math.round(frameRect.left) : -1,
        frameRect && frameRect.width > 0 ? Math.round(width - frameRect.right) : -1,
        centerRect && centerRect.width > 0 ? Math.round(centerRect.left) : -1,
        centerRect ? Math.round(centerRect.width) : -1,
        px(root.getPropertyValue('--dsh-host-safe-left')), px(root.getPropertyValue('--dsh-host-safe-right')),
        envLeft, envRight, envBottom
      ];
    })()`;
    try {
      const raw = await this.controller.runJavaScript(script);
      const values = JSON.parse(raw) as number[];
      if (!Array.isArray(values) || values.length !== 24 ||
        !values.every(value => Number.isInteger(value) && value >= -1 && value <= 20000)) {
        this.bottomLayoutReport = '布局尚未就绪';
        return;
      }
      const keyboardText = values[12] === 1 ? 'shown' : values[12] === 0 ? 'hidden' : '?';
      this.bottomLayoutReport = '底栏 窗口／可视区／手势区／外框／对话／滚动区／底栏／输入框／统计栏：' + values.slice(0, 9).join(' / ')
        + '\n键盘垫高／底栏下边距／外框下边距／键盘：' + values.slice(9, 12).join(' / ') + ' / ' + keyboardText
        + '\n横向 窗口宽／可视区宽／外框左／外框右／中心列左／中心列宽／宿主左／宿主右／环境左／环境右／环境底：' + values.slice(13).join(' / ');
    } catch (error) { this.bottomLayoutReport = '布局测量未完成'; }
  }

  private hideAcceptedKeyboard(): void {
    // The authenticated foreground client owns send acceptance; this path
    // has no payload, request replay, model call or arbitrary JS bridge.
    try { inputMethod.getController().hideTextInput().catch(() => {}); }
    catch (error) { /* Focus release in the web composer remains the fallback. */ }
  }

  private openExternalUrl(rawUrl: string): void {
    const trimmed = rawUrl.trim();
    if (!/^https:\/\//i.test(trimmed) || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      return;
    }
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext | undefined;
      if (!context) { return; }
      context.openLink(trimmed, { appLinkingOnly: false }).catch(() => {
        this.append('无法拉起系统浏览器打开外部链接');
      });
    } catch (error) {
      this.append('无法拉起系统浏览器打开外部链接');
    }
  }

  private interceptHostNavigation(url: string, mainFrame: boolean = true): boolean {
    if (this.entryOrigin !== '' && url.startsWith(this.entryOrigin + '/__harmony_host__/open-external?url=')) {
      if (mainFrame) {
        try {
          const encoded = url.slice((this.entryOrigin + '/__harmony_host__/open-external?url=').length);
          this.openExternalUrl(decodeURIComponent(encoded));
        } catch (error) {}
      }
      return true;
    }
    if (this.entryOrigin !== '' && url.startsWith(this.entryOrigin + '/__harmony_host__/keyboard-hide')) {
      if (mainFrame && url === this.entryOrigin + '/__harmony_host__/keyboard-hide') { this.hideAcceptedKeyboard(); }
      return true;
    }
    if (this.entryOrigin !== '' && url.startsWith(this.entryOrigin + '/__harmony_host__/system-prompts-save/')) {
      const ticket = url.slice((this.entryOrigin + '/__harmony_host__/system-prompts-save/').length);
      if (mainFrame && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ticket)) {
        void this.saveStaticDocument(ticket, 'system-prompts');
      }
      return true;
    }
    if (this.entryOrigin !== '' && url.startsWith(this.entryOrigin + '/__harmony_host__/card-archive-save/')) {
      const ticket = url.slice((this.entryOrigin + '/__harmony_host__/card-archive-save/').length);
      if (mainFrame && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ticket)) {
        void this.saveStaticDocument(ticket, 'card-archive');
      }
      return true;
    }
    if (this.entryOrigin !== '' && url.startsWith(this.entryOrigin + '/__harmony_host__/backup-save/')) {
      const ticket = url.slice((this.entryOrigin + '/__harmony_host__/backup-save/').length);
      if (mainFrame && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ticket)) {
        void this.saveGameBackup(ticket);
      }
      return true;
    }
    if (this.entryOrigin !== '' && url === this.entryOrigin + '/__harmony_host__/diagnostics') {
      this.showNativeStatus = true;
      this.refreshNodeStatus();
      this.schedulePolling(this.desiredPollInterval());
      return true;
    }
    const websocketOrigin = this.entryOrigin.replace('http://', 'ws://');
    const allowed = (!mainFrame && url === 'about:blank') || (this.entryOrigin !== '' &&
      (url === this.entryOrigin || url.startsWith(this.entryOrigin + '/') ||
       url.startsWith(this.entryOrigin + '?') || url.startsWith(websocketOrigin + '/')));
    if (!allowed) {
      if (mainFrame && /^https:\/\//i.test(url)) {
        this.openExternalUrl(url);
      } else {
        const originMatch = url.match(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i);
        this.append('已阻止非本机导航：' + (originMatch ? originMatch[0] : 'external'));
      }
    }
    return !allowed;
  }

  private async saveGameBackup(ticket: string): Promise<void> {
    if (this.backupActive) { return; }
    const generation = this.themeGeneration;
    this.backupActive = true;
    AppStorage.setOrCreate<boolean>('harmonyBackupActive', true);
    const operation = ++this.backupOperation;
    try {
      const outcome = await this.backupWriter.save(this.entryOrigin, ticket,
        this.getUIContext().getHostContext() as common.UIAbilityContext,
        message => { if (generation === this.themeGeneration) { this.backupStatus = message; } });
      if (generation === this.themeGeneration && outcome === 'cancelled') { this.backupStatus = '已取消保存，原存档未改变'; }
    } catch (error) {
      if (generation === this.themeGeneration) { this.backupStatus = '备份保存未完成；请重新导出，不要把空文件或部分文件当成备份'; }
    } finally {
      this.backupActive = false;
      AppStorage.setOrCreate<boolean>('harmonyBackupActive', false);
      setTimeout(() => { if (generation === this.themeGeneration && operation === this.backupOperation) { this.backupStatus = ''; } }, 6000);
    }
  }

  private async saveStaticDocument(ticket: string, mode: string): Promise<void> {
    if (this.backupActive) { return; }
    const generation = this.themeGeneration;
    this.backupActive = true;
    AppStorage.setOrCreate<boolean>('harmonyBackupActive', true);
    const operation = ++this.backupOperation;
    const title = mode === 'card-archive' ? '静态人物卡包' : '系统提示词';
    try {
      const outcome = await this.backupWriter.save(this.entryOrigin, ticket,
        this.getUIContext().getHostContext() as common.UIAbilityContext,
        message => { if (generation === this.themeGeneration) { this.backupStatus = message; } }, mode);
      if (generation === this.themeGeneration && outcome === 'cancelled') { this.backupStatus = '已取消保存' + title; }
    } catch (error) {
      if (generation === this.themeGeneration) { this.backupStatus = title + '保存未完成；请重新导出，不要使用部分文件'; }
    } finally {
      this.backupActive = false;
      AppStorage.setOrCreate<boolean>('harmonyBackupActive', false);
      setTimeout(() => { if (generation === this.themeGeneration && operation === this.backupOperation) { this.backupStatus = ''; } }, 6000);
    }
  }

  onBackPress(): boolean {
    if (this.entryUrl !== '' && this.showNativeStatus) {
      this.showNativeStatus = false;
      this.schedulePolling(this.desiredPollInterval());
      return true;
    }
    return false;
  }

  private refreshNodeStatus(): void {
    this.refreshSafeInsets();
    this.refreshPageTheme();
    this.refreshInstallMetrics();
    try {
      const status = JSON.parse(probe.getStatus()) as BridgeStatus;
      this.nativeVersions = { node: this.safeVersion(status.versions?.node),
        v8: this.safeVersion(status.versions?.v8), uv: this.safeVersion(status.versions?.uv) };
      this.nodeState = ['not-started', 'starting', 'running', 'stopping', 'stopped', 'failed'].includes(status.state) ? status.state : 'unknown';
      if (status.state === 'failed' || status.state === 'stopped') {
        AppStorage.setOrCreate<boolean>('harmonyHostRunning', false);
        this.clearPolling();
        this.entryUrl = '';
        this.entryOrigin = '';
        this.lastInsetsSignature = '';
        this.showNativeStatus = true;
        this.nativeStatusAutoCollapsed = false;
        this.append('Node 宿主已停止；请重新打开应用');
        return;
      }
      AppStorage.setOrCreate<boolean>('harmonyHostRunning', status.state === 'running' || status.state === 'starting');
      if (status.nodeStatus !== '') {
        const report = JSON.parse(status.nodeStatus) as HostReport;
        if (status.state === 'stopped' || report.status === 'stopped') {
          AppStorage.setOrCreate<boolean>('harmonyHostRunning', false);
          this.clearPolling();
          this.entryUrl = '';
          this.entryOrigin = '';
          this.lastInsetsSignature = '';
          this.showNativeStatus = true;
          this.nativeStatusAutoCollapsed = false;
          this.append('Node 宿主已停止；请重新打开应用');
        }
        else if (status.state === 'running' && !AppStorage.get<boolean>('harmonyStartupTimedOut') &&
            report.status === 'passed' && report.entryUrl !== undefined && report.entryUrl !== '' &&
            report.entryOrigin !== undefined && report.entryOrigin !== '' && this.entryUrl === '') {
          this.entryUrl = report.entryUrl;
          this.entryOrigin = report.entryOrigin;
          if (!this.nativeStatusAutoCollapsed) {
            this.nativeStatusAutoCollapsed = true;
            this.showNativeStatus = false;
          }
          this.append('authenticated DSH entry is ready');
        }
      }
      if (this.pollTimer !== -1) { this.schedulePolling(this.desiredPollInterval()); }
    } catch (error) {
      this.nodeState = '状态读取失败';
    }
  }

  private updateCopyProgress(phase: string = 'copying'): void {
    this.runtimeInstall = {
      phase: phase, currentRuntimeDirectory: '', previousRuntimeDirectory: '', candidateRuntimeDirectory: '',
      errorCode: '', files: this.copyFiles, bytes: this.copyBytes, totalFiles: 2,
      totalBytes: this.copyTotalBytes, verifyMs: 0
    };
    this.hostReport = JSON.stringify(this.runtimeInstall, null, 2);
  }

  // getRawFd returns an HAP slice, not a standalone file: seek to its offset,
  // bound every read by remaining length, and release through ResourceManager.
  private async extractRawFile(context: common.UIAbilityContext, rawPath: string, destination: string): Promise<void> {
    const raw = await context.resourceManager.getRawFd(rawPath);
    const temporary = destination + '.tmp';
    try {
      if (!Number.isSafeInteger(raw.length) || raw.length <= 0) {
        throw new Error('RAWFILE_EMPTY');
      }
      const directory = destination.substring(0, destination.lastIndexOf('/'));
      if (!fs.accessSync(directory)) { fs.mkdirSync(directory, true); }
      const file = fs.openSync(temporary, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        fs.lseek(raw.fd, raw.offset, fs.WhenceType.SEEK_SET);
        const buffer = new ArrayBuffer(262144);
        let remaining = raw.length;
        while (remaining > 0) {
          this.assertStartupActive();
          const count = await fs.read(raw.fd, buffer, { length: Math.min(buffer.byteLength, remaining) });
          if (count <= 0 || count > remaining) { throw new Error('RAWFILE_TRUNCATED'); }
          let written = 0;
          while (written < count) {
            const slice = written === 0 && count === buffer.byteLength ? buffer : buffer.slice(written, count);
            const size = await fs.write(file.fd, slice);
            if (size <= 0 || size > count - written) { throw new Error('RAWFILE_WRITE_FAILED'); }
            written += size;
            if (this.payloadCopyActive && rawPath.startsWith('runtime-payload/')) {
              this.copyBytes += size;
              const step = this.copyTotalBytes > 524288 ? 524288 : 0;
              if (this.copyBytes - this.lastProgressBytes >= step || this.copyBytes >= this.copyTotalBytes) {
                this.lastProgressBytes = this.copyBytes;
                this.updateCopyProgress();
              }
            }
          }
          remaining -= count;
        }
        if (rawPath.startsWith('runtime-payload/')) { fs.fsyncSync(file.fd); }
      } finally { fs.closeSync(file); }
      fs.renameSync(temporary, destination);
      if (this.payloadCopyActive && rawPath.startsWith('runtime-payload/')) {
        this.copyFiles++;
        this.updateCopyProgress();
      }
    } finally {
      try {
        if (fs.accessSync(temporary)) { fs.unlinkSync(temporary); }
      } finally { await context.resourceManager.closeRawFd(rawPath); }
    }
  }

  private assertStartupActive(): void {
    if (AppStorage.get<boolean>('harmonyStartupTimedOut')) { throw new Error('STARTUP_TIMEOUT'); }
  }

  private payloadStampText(sha256: string, bytes: number, stat: fs.Stat): string {
    return sha256 + '\n' + String(bytes) + '\n' + String(stat.ino) + '\n' + String(stat.mtime) + '\n' + String(stat.ctime);
  }

  private writePayloadStamp(directory: string, stamp: string): void {
    const target = directory + '/.verified-stamp';
    const temp = target + '.tmp';
    try {
      const handle = fs.openSync(temp, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try { fs.writeSync(handle.fd, stamp); } finally { fs.closeSync(handle); }
      fs.renameSync(temp, target);
    } catch (error) {
      try { if (fs.accessSync(temp)) { fs.unlinkSync(temp); } } catch (ignored) {}
    }
  }

  private async payloadValid(directory: string, manifestText: string, sha256: string, bytes: number, allowFastStamp: boolean = true): Promise<boolean> {
    try {
      const archive = directory + '/runtime-payload.tar.gz';
      if (fs.readTextSync(directory + '/runtime-payload.json') !== manifestText) { return false; }
      const stat = fs.lstatSync(archive);
      if (stat.isSymbolicLink() || stat.size !== bytes) { return false; }
      const expectedStamp = this.payloadStampText(sha256, bytes, stat);
      if (allowFastStamp) {
        try {
          const stampPath = directory + '/.verified-stamp';
          const stampStat = fs.lstatSync(stampPath);
          if (!stampStat.isSymbolicLink() && stampStat.size <= 512 && fs.readTextSync(stampPath) === expectedStamp) {
            return true;
          }
        } catch (ignored) {}
      }
      if ((await hash.hash(archive, 'sha256')).toLowerCase() !== sha256) { return false; }
      const after = fs.lstatSync(archive);
      if (after.ino === stat.ino && after.size === bytes && after.mtime === stat.mtime && after.ctime === stat.ctime) {
        this.writePayloadStamp(directory, expectedStamp);
      }
      return true;
    } catch (error) { return false; }
  }

  private formatBytes(bytes: number): string {
    if (bytes >= 1073741824) { return (bytes / 1073741824).toFixed(2) + ' GB'; }
    if (bytes >= 1048576) { return (bytes / 1048576).toFixed(1) + ' MB'; }
    if (bytes >= 1024) { return (bytes / 1024).toFixed(1) + ' KB'; }
    return String(bytes) + ' B';
  }

  private yieldUiTurn(): Promise<void> {
    return new Promise<void>((resolve: () => void) => { setTimeout(resolve, 0); });
  }

  private async readRuntimeManifestEntry(directory: string, displayName: string): Promise<StorageEntry | null> {
    try {
      const manifestPath = directory + '/runtime-manifest.json';
      const stat = await fs.lstat(manifestPath);
      if (stat.isSymbolicLink() || stat.isDirectory() || stat.size <= 0 || stat.size > 2097152) { return null; }
      const parsed = JSON.parse(fs.readTextSync(manifestPath)) as RuntimeManifestSize;
      const bytes = parsed.bytes;
      const files = parsed.files;
      if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 &&
        typeof files === 'number' && Number.isFinite(files) && files >= 0) {
        return { name: displayName + '[清单]', bytes: bytes, files: files };
      }
    } catch (error) {}
    return null;
  }

  private async scanStorageEntryAsync(target: string, displayName: string, entryBudget: number, deadlineMs: number, skipPaths?: Set<string>): Promise<StorageEntry> {
    const out: StorageEntry = { name: displayName, bytes: 0, files: 0, truncated: false };
    try {
      const rootStat = fs.lstatSync(target);
      if (rootStat.isSymbolicLink()) { return out; }
      if (!rootStat.isDirectory()) {
        out.bytes = rootStat.size;
        out.files = 1;
        return out;
      }
      const fromManifest = await this.readRuntimeManifestEntry(target, displayName);
      if (fromManifest !== null) { return fromManifest; }
      const stack: StorageScanNode[] = [{ path: target, depth: 0 }];
      let steps = 0;
      while (stack.length > 0) {
        if (this.pageDisappeared || steps >= entryBudget || Date.now() >= deadlineMs) {
          out.truncated = true;
          break;
        }
        const current = stack.pop() as StorageScanNode;
        if (current.depth > 0 && skipPaths && skipPaths.has(current.path)) { continue; }
        steps++;
        if (steps % 64 === 0) { await this.yieldUiTurn(); }
        try {
          const stat = current.depth === 0 ? rootStat : fs.lstatSync(current.path);
          if (stat.isSymbolicLink()) { continue; }
          if (!stat.isDirectory()) {
            out.bytes += stat.size;
            out.files++;
            continue;
          }
          if (current.depth > 0) {
            const subManifest = await this.readRuntimeManifestEntry(current.path, current.path);
            if (subManifest !== null) {
              out.bytes += subManifest.bytes;
              out.files += subManifest.files;
              continue;
            }
          }
          if (current.depth >= 12) {
            out.truncated = true;
            continue;
          }
          const names = fs.listFileSync(current.path);
          for (let i = names.length - 1; i >= 0; i--) {
            stack.push({ path: current.path + '/' + names[i], depth: current.depth + 1 });
          }
        } catch (error) {}
      }
    } catch (error) {}
    return out;
  }

  private async summarizeSubdirectories(directory: string, limit: number, perChildBudget: number, perChildMs: number): Promise<string> {
    try {
      const names = fs.listFileSync(directory);
      const list: StorageEntry[] = [];
      for (const name of names) {
        if (this.pageDisappeared) { return ''; }
        const scanned = await this.scanStorageEntryAsync(directory + '/' + name, name, perChildBudget, Date.now() + perChildMs);
        if (scanned.bytes > 0 || scanned.truncated) { list.push(scanned); }
        await this.yieldUiTurn();
      }
      list.sort((a: StorageEntry, b: StorageEntry) => b.bytes - a.bytes);
      return list.slice(0, limit)
        .map((item: StorageEntry) => item.name + ' ' + this.formatBytes(item.bytes) + (item.truncated ? '+' : ''))
        .join('、');
    } catch (error) {
      return '';
    }
  }

  private readInstallStateFile(parent: string): InstallStateFile | null {
    try {
      const target = parent + '/dsh-runtime-install-state.json';
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || stat.isDirectory() || stat.size <= 0 || stat.size > 524288) { return null; }
      return JSON.parse(fs.readTextSync(target)) as InstallStateFile;
    } catch (error) {
      return null;
    }
  }

  private clearDuplicatePreviousInState(parent: string): void {
    const target = parent + '/dsh-runtime-install-state.json';
    const temp = target + '.tmp';
    try {
      const raw = JSON.parse(fs.readTextSync(target)) as Record<string, Object | null>;
      raw['previous'] = null;
      const handle = fs.openSync(temp, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try { fs.writeSync(handle.fd, JSON.stringify(raw, null, 2) + '\n'); } finally { fs.closeSync(handle); }
      fs.renameSync(temp, target);
    } catch (error) {
      try { if (fs.accessSync(temp)) { fs.unlinkSync(temp); } } catch (ignored) {}
    }
  }

  private async cleanOldVersions(): Promise<void> {
    if (this.storageCleaning || this.storageScanning) { return; }
    this.storageCleaning = true;
    this.storageReport = '正在计算可清理的旧版本目录…';
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const parent = AppStorage.get<string>('harmonyFilesRoot') || context.filesDir;
      const state = this.readInstallStateFile(parent);
      if (state === null || state.schema !== 2 || !state.current?.runtimeDirectory) {
        this.storageReport = '尚无已确认的运行版本，为防止误删已跳过清理。';
        return;
      }
      const duplicatePrev = state.phase === 'confirmed'
        && Boolean(state.previous?.runtimeDirectory)
        && state.previous?.runtimeDirectory !== state.current?.runtimeDirectory
        && Boolean(state.current?.payloadSha256)
        && state.previous?.payloadSha256 === state.current?.payloadSha256;
      const dupPrevName = duplicatePrev ? (state.previous?.runtimeDirectory || '') : '';

      const keepRuntimes = new Set<string>();
      const addRuntime = (value?: string): void => { if (value && value !== '') { keepRuntimes.add(value); } };
      addRuntime(state.current?.runtimeDirectory);
      if (!duplicatePrev) { addRuntime(state.previous?.runtimeDirectory); }
      addRuntime(state.candidate?.runtimeDirectory);
      addRuntime(state.unverifiableLegacyRuntimeDirectory);
      addRuntime(state.unverifiablePreviousRuntimeDirectory);

      const resPayloadArchive = (context.resourceDir || '') !== '' ? context.resourceDir + '/runtime-payload/runtime-payload.tar.gz' : '';
      const clearLegacyPayloads = resPayloadArchive !== '' && fs.accessSync(resPayloadArchive);
      const keepPayloads = new Set<string>();
      const addPayload = (value?: string | null): void => { if (value && /^[a-f0-9]{64}$/.test(value)) { keepPayloads.add(value); } };
      if (!clearLegacyPayloads) {
        addPayload(state.current?.payloadSha256);
        addPayload(state.previous?.payloadSha256);
        addPayload(state.candidate?.payloadSha256);
      }

      const activeHost = this.rootPath !== '' ? this.rootPath.substring(this.rootPath.lastIndexOf('/') + 1) : '';
      const keepHosts = new Set<string>();
      if (activeHost !== '') { keepHosts.add(activeHost); }
      if (state.hostDirectory && state.hostDirectory !== '') { keepHosts.add(state.hostDirectory); }

      const runtimePattern = /^dsh-(?:runtime(?:-(?:device|perf-v[0-9]+|v[0-9][a-zA-Z0-9._-]*))?|tavern-runtime-(?:device|v[0-9]+(?:-[a-f0-9]{8,16})?(?:-repair-[a-f0-9]{8})*))$/;
      const stagingPattern = /^(?:\.runtime-install-[a-f0-9]+|\.tavern-v36-runtime-[a-zA-Z0-9_-]+)$/;
      const payloadPattern = /^(?:[a-f0-9]{64}|\.[a-f0-9]{64}-[a-zA-Z0-9-]+\.tmp)$/;
      const hostPattern = /^host-(\d+)$/;

      const targets: string[] = [];
      const hostsAll: HostDirRecord[] = [];
      const preservedLegacyHomes: string[] = [];
      for (const name of await fs.listFile(parent)) {
        if ((runtimePattern.test(name) || stagingPattern.test(name)) && !keepRuntimes.has(name)) {
          targets.push(parent + '/' + name);
          continue;
        }
        if (name === 'reliability-verification-v1' && parent === context.filesDir) {
          targets.push(parent + '/' + name);
          continue;
        }
        if (name === 'dsh-home' || name === 'dsh-home-harmony-v1' || name === 'dsh-home-harmony-v2') {
          preservedLegacyHomes.push(name);
          continue;
        }
        const match = hostPattern.exec(name);
        if (match && !keepHosts.has(name)) {
          hostsAll.push({ name: name, ts: Number(match[1]) || 0 });
        }
      }
      hostsAll.sort((a: HostDirRecord, b: HostDirRecord) => b.ts - a.ts);
      for (let i = 5; i < hostsAll.length; i++) {
        targets.push(parent + '/' + hostsAll[i].name);
      }
      const payloadRoot = parent + '/runtime-payload';
      if (fs.accessSync(payloadRoot)) {
        try {
          const pStat = await fs.lstat(payloadRoot);
          if (!pStat.isSymbolicLink() && pStat.isDirectory()) {
            if (clearLegacyPayloads) {
              targets.push(payloadRoot);
            } else {
              for (const name of await fs.listFile(payloadRoot)) {
                if (payloadPattern.test(name) && !keepPayloads.has(name)) {
                  targets.push(payloadRoot + '/' + name);
                }
              }
            }
          }
        } catch (ignored) {}
      }
      const legacyNote = preservedLegacyHomes.length > 0
        ? '（为防丢旧数据已保留历史目录：' + preservedLegacyHomes.join('、') + '）' : '';
      if (targets.length === 0) {
        this.storageReport = '没有可清理的旧版本运行时目录' + legacyNote;
        return;
      }
      let removed = 0;
      const failedNames: string[] = [];
      let removedDupPrev = false;
      for (let i = 0; i < targets.length; i++) {
        if (this.pageDisappeared) { return; }
        const full = targets[i];
        const shortName = full.substring(full.lastIndexOf('/') + 1);
        this.storageReport = '正在清理旧版本 (' + String(i + 1) + '/' + String(targets.length) + ')：' + shortName;
        await this.yieldUiTurn();
        try {
          const st = await fs.lstat(full);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            await fs.rmdir(full);
            removed++;
            if (dupPrevName !== '' && full === parent + '/' + dupPrevName) { removedDupPrev = true; }
          }
        } catch (error) {
          failedNames.push(shortName);
        }
      }
      if (removedDupPrev) { this.clearDuplicatePreviousInState(parent); }
      this.storageCleaning = false;
      const suffix = failedNames.length > 0 ? '，失败 ' + String(failedNames.length) + ' 项（' + failedNames.slice(0, 3).join('、') + '）' : '';
      this.append('旧版本清理完成：移除 ' + String(removed) + ' 项' + suffix);
      await this.measureStorageUsage();
      if (!this.pageDisappeared) {
        this.storageReport = '已清理旧版本：' + String(removed) + ' 项' + suffix + legacyNote + '\n' + this.storageReport;
      }
    } catch (error) {
      if (!this.pageDisappeared) {
        this.storageReport = '旧版本清理未完成';
      }
    } finally {
      this.storageCleaning = false;
    }
  }

  private async cleanLegacyHomes(): Promise<void> {
    if (this.storageCleaning || this.storageScanning) { return; }
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    const parent = AppStorage.get<string>('harmonyFilesRoot') || context.filesDir;
    const legacyNames: string[] = ['dsh-home', 'dsh-home-harmony-v1', 'dsh-home-harmony-v2'];
    const existing: string[] = [];
    for (const name of legacyNames) {
      const full = parent + '/' + name;
      try {
        const st = await fs.lstat(full);
        if (!st.isSymbolicLink() && st.isDirectory()) { existing.push(name); }
      } catch (ignored) {}
    }
    if (existing.length === 0) {
      this.confirmLegacyHomeClean = false;
      this.storageReport = '没有旧版历史数据目录（dsh-home / v1 / v2）。当前 v3.6 数据位于 dsh-home-harmony-v3，不受影响。';
      return;
    }
    if (!this.confirmLegacyHomeClean) {
      this.confirmLegacyHomeClean = true;
      if (this.confirmLegacyHomeTimer !== -1) { clearTimeout(this.confirmLegacyHomeTimer); }
      this.confirmLegacyHomeTimer = setTimeout(() => {
        this.confirmLegacyHomeTimer = -1;
        this.confirmLegacyHomeClean = false;
      }, 10000);
      this.storageReport = '检测到旧版历史数据目录：' + existing.join('、')
        + '（不含当前 v3.6 的 dsh-home-harmony-v3）。请在 10 秒内再次点击按钮确认删除。';
      return;
    }
    this.confirmLegacyHomeClean = false;
    if (this.confirmLegacyHomeTimer !== -1) {
      clearTimeout(this.confirmLegacyHomeTimer);
      this.confirmLegacyHomeTimer = -1;
    }
    this.storageCleaning = true;
    try {
      let removed = 0;
      const failedNames: string[] = [];
      for (let i = 0; i < existing.length; i++) {
        if (this.pageDisappeared) { return; }
        const name = existing[i];
        this.storageReport = '正在删除旧版数据 (' + String(i + 1) + '/' + String(existing.length) + ')：' + name;
        await this.yieldUiTurn();
        try {
          await fs.rmdir(parent + '/' + name);
          removed++;
        } catch (error) {
          failedNames.push(name);
        }
      }
      this.storageCleaning = false;
      const suffix = failedNames.length > 0 ? '，失败：' + failedNames.join('、') : '';
      this.append('旧版历史数据清理完成：移除 ' + String(removed) + ' 项' + suffix);
      await this.measureStorageUsage();
      if (!this.pageDisappeared) {
        this.storageReport = '已删除旧版数据：' + String(removed) + ' 项' + suffix + '\n' + this.storageReport;
      }
    } finally {
      this.storageCleaning = false;
    }
  }

  private async measureStorageUsage(): Promise<void> {
    if (this.storageScanning || this.storageCleaning) { return; }
    this.storageScanning = true;
    this.storageReport = '正在读取系统存储统计…';
    let systemLine = '';
    try {
      try {
        const stats = await storageStatistics.getCurrentBundleStats();
        systemLine = '系统统计 应用／数据／缓存：' + this.formatBytes(stats.appSize) + ' / '
          + this.formatBytes(stats.dataSize) + ' / ' + this.formatBytes(stats.cacheSize);
        if (!this.pageDisappeared) { this.storageReport = systemLine + '\n正在全沙箱异步扫描明细…'; }
      } catch (error) {
        systemLine = '系统统计：暂不可用';
      }
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const parent = AppStorage.get<string>('harmonyFilesRoot') || context.filesDir;
      const state = this.readInstallStateFile(parent);
      const stateLine = state !== null
        ? '\n当前版本：' + (state.current?.runtimeDirectory || '无')
          + ' ｜ 回滚备胎：' + (state.previous?.runtimeDirectory || '无')
          + ' ｜ 状态：' + (state.phase || '?')
          + (state.errorCode ? ' (' + state.errorCode + ')' : '')
        : '';

      const topEntries: StorageEntry[] = [];
      let totalBytes = 0;
      let totalFiles = 0;
      let anyTruncated = false;
      const topNames = await fs.listFile(parent);
      for (const name of topNames) {
        if (this.pageDisappeared) { return; }
        const scanned = await this.scanStorageEntryAsync(parent + '/' + name, name, 30000, Date.now() + 1500);
        totalBytes += scanned.bytes;
        totalFiles += scanned.files;
        if (scanned.truncated) { anyTruncated = true; }
        topEntries.push(scanned);
        await this.yieldUiTurn();
      }
      topEntries.sort((a: StorageEntry, b: StorageEntry) => b.bytes - a.bytes);
      const topSummary = topEntries.slice(0, 10)
        .map((item: StorageEntry) => item.name + ' ' + this.formatBytes(item.bytes) + (item.truncated ? '+' : '') + ' (' + String(item.files) + ')')
        .join('；');

      // 展开 filesDir 下超过 20 MB 且非 [清单] 的大目录（定位历史 dsh-home 等内部构成）
      const heavyBreakdown: string[] = [];
      for (const item of topEntries) {
        if (heavyBreakdown.length >= 3 || this.pageDisappeared) { break; }
        if (item.name.endsWith('[清单]') || (item.bytes < 20971520 && !item.truncated)) { continue; }
        const sub = await this.summarizeSubdirectories(parent + '/' + item.name, 4, 15000, 1000);
        if (sub !== '') { heavyBreakdown.push(item.name + '→[' + sub + ']'); }
      }

      // 扫描 filesDir 之外的整个应用沙箱（haps/entry 同级与 /data/storage/el2/base 顶层）
      const extraEntries: StorageEntry[] = [];
      const scannedDirs = new Set<string>([parent]);
      const addExtraScan = async (dirPath: string, label: string, skip?: Set<string>): Promise<void> => {
        if (!dirPath || dirPath === '' || scannedDirs.has(dirPath) || this.pageDisappeared) { return; }
        scannedDirs.add(dirPath);
        try {
          if (!fs.accessSync(dirPath)) { return; }
          const entry = await this.scanStorageEntryAsync(dirPath, label, 25000, Date.now() + 1200, skip);
          if (entry.bytes > 0 || entry.truncated) {
            if (entry.truncated) { anyTruncated = true; }
            extraEntries.push(entry);
          }
          await this.yieldUiTurn();
        } catch (ignored) {}
      };
      const hapRoot = parent.endsWith('/files') ? parent.substring(0, parent.length - 6) : '';
      if (hapRoot !== '' && fs.accessSync(hapRoot)) {
        try {
          for (const sibling of await fs.listFile(hapRoot)) {
            await addExtraScan(hapRoot + '/' + sibling, 'entry/' + sibling);
          }
        } catch (ignored) {}
      }
      const el2Base = hapRoot.endsWith('/haps/entry') ? hapRoot.substring(0, hapRoot.length - 11) : '';
      if (el2Base !== '' && fs.accessSync(el2Base)) {
        try {
          const skipHaps = new Set<string>([hapRoot]);
          for (const baseChild of await fs.listFile(el2Base)) {
            const full = el2Base + '/' + baseChild;
            if (baseChild === 'haps') {
              await addExtraScan(full, 'base/haps(其他)', skipHaps);
            } else {
              await addExtraScan(full, 'base/' + baseChild);
            }
          }
        } catch (ignored) {}
      }
      try {
        const appCtx = context.getApplicationContext();
        await addExtraScan(appCtx.filesDir, 'app/files');
        await addExtraScan(appCtx.cacheDir, 'app/cache');
        await addExtraScan(appCtx.tempDir, 'app/temp');
        await addExtraScan(appCtx.databaseDir, 'app/database');
      } catch (ignored) {}
      await addExtraScan(context.cacheDir, 'entry/cache');
      await addExtraScan(context.tempDir, 'entry/temp');
      await addExtraScan(context.databaseDir, 'entry/database');
      extraEntries.sort((a: StorageEntry, b: StorageEntry) => b.bytes - a.bytes);
      const extraSummary = extraEntries.slice(0, 8)
        .map((item: StorageEntry) => item.name + ' ' + this.formatBytes(item.bytes) + (item.truncated ? '+' : '') + ' (' + String(item.files) + ')')
        .join('；');

      const tavernRoot = parent + '/dsh-home-harmony-v3/profile-data/tavern';
      const dataSummary = (fs.accessSync(tavernRoot) && !this.pageDisappeared)
        ? await this.summarizeSubdirectories(tavernRoot, 6, 15000, 1000) : '';
      const truncatedTag = anyTruncated ? '（部分大目录已限流）' : '';
      if (!this.pageDisappeared) {
        this.storageReport = systemLine
          + stateLine
          + '\nfilesDir（共 ' + String(topNames.length) + ' 项）：' + this.formatBytes(totalBytes) + ' / ' + String(totalFiles) + ' 文件' + truncatedTag
          + '\n顶层前10：' + (topSummary || '无')
          + (heavyBreakdown.length > 0 ? '\n大目录展开：' + heavyBreakdown.join('；') : '')
          + '\n其他沙箱目录：' + (extraSummary || '全部 0 B')
          + (dataSummary !== '' ? '\n酒馆数据：' + dataSummary : '');
      }
    } catch (error) {
      if (!this.pageDisappeared) {
        this.storageReport = (systemLine !== '' ? systemLine + '\n' : '') + '目录明细扫描未完成';
      }
    } finally {
      this.storageScanning = false;
    }
  }

  private async prepareRuntimePayload(context: common.UIAbilityContext): Promise<string> {
    const resourceDir = context.resourceDir || '';
    if (resourceDir !== '') {
      const resPayloadDir = resourceDir + '/runtime-payload';
      const resManifestPath = resPayloadDir + '/runtime-payload.json';
      const resArchivePath = resPayloadDir + '/runtime-payload.tar.gz';
      let hasResfile = false;
      try {
        hasResfile = fs.accessSync(resManifestPath) && fs.accessSync(resArchivePath);
      } catch (ignored) {}
      if (hasResfile) {
        const manifestText = fs.readTextSync(resManifestPath);
        const incoming = JSON.parse(manifestText) as RuntimePayloadManifest;
        const sha256 = incoming.archive?.sha256 || '';
        const bytes = incoming.archive?.bytes || 0;
        if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(bytes) || bytes <= 0) {
          throw new Error('RUNTIME_PAYLOAD_MANIFEST_INVALID');
        }
        const stat = fs.lstatSync(resArchivePath);
        if (stat.isSymbolicLink() || stat.size !== bytes) {
          throw new Error('RUNTIME_PAYLOAD_CACHE_INVALID');
        }
        return resPayloadDir;
      }
    }
    const parent = AppStorage.get<string>('harmonyFilesRoot') || context.filesDir;
    const payloadDirectory = parent + '/runtime-payload';
    const rawManifest = await context.resourceManager.getRawFileContent('runtime-payload/runtime-payload.json');
    const manifestText = util.TextDecoder.create('utf-8').decodeToString(rawManifest);
    const incoming = JSON.parse(manifestText) as RuntimePayloadManifest;
    const sha256 = incoming.archive?.sha256 || '';
    const bytes = incoming.archive?.bytes || 0;
    if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(bytes) || bytes <= 0) {
      throw new Error('RUNTIME_PAYLOAD_MANIFEST_INVALID');
    }
    const destination = payloadDirectory + '/' + sha256;
    if (await this.payloadValid(destination, manifestText, sha256, bytes)) { return destination; }
    if (!fs.accessSync(payloadDirectory)) { fs.mkdirSync(payloadDirectory, true); }
    // A failed/corrupted cache is never trusted just because its manifest matches.
    // Keep both files invisible until the complete pair has passed verification.
    for (let attempt = 0; attempt < 2; attempt++) {
      const staging = payloadDirectory + '/.' + sha256 + '-' + util.generateRandomUUID() + '.tmp';
      fs.mkdirSync(staging);
      try {
        this.payloadCopyActive = true;
        this.copyBytes = 0;
        this.lastProgressBytes = 0;
        this.copyFiles = 0;
        this.copyTotalBytes = bytes + rawManifest.byteLength;
        this.updateCopyProgress();
        await this.extractRawFile(context, 'runtime-payload/runtime-payload.tar.gz', staging + '/runtime-payload.tar.gz');
        await this.extractRawFile(context, 'runtime-payload/runtime-payload.json', staging + '/runtime-payload.json');
        this.updateCopyProgress('verifying-cache');
        if (!await this.payloadValid(staging, manifestText, sha256, bytes, false)) { throw new Error('RUNTIME_PAYLOAD_CACHE_INVALID'); }
        this.assertStartupActive();
        if (fs.accessSync(destination)) { fs.rmdirSync(destination); }
        fs.renameSync(staging, destination);
        return destination;
      } catch (error) {
        if (attempt === 1) { throw new Error('RUNTIME_PAYLOAD_CACHE_INVALID'); }
      } finally {
        this.payloadCopyActive = false;
        if (fs.accessSync(staging)) { fs.rmdirSync(staging); }
      }
    }
    throw new Error('RUNTIME_PAYLOAD_CACHE_INVALID');
  }

  private async startHost(): Promise<void> {
    if (this.running || AppStorage.get<boolean>('harmonyHostAttempted')) {
      return;
    }
    this.running = true;
    AppStorage.setOrCreate<boolean>('harmonyHostAttempted', true);
    this.clearPolling();
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const parent = AppStorage.get<string>('harmonyFilesRoot') || context.filesDir;
      const root = AppStorage.get<string>('harmonyHostRoot') || parent + '/host-' + Date.now();
      this.rootPath = root;
      if (!fs.accessSync(root)) { fs.mkdirSync(root, true); }
      AppStorage.setOrCreate<string>('harmonyHostRoot', root);
      this.refreshNodeStatus();
      const files: Array<[string, string]> = [
        ['node-runtime/boot-server.cjs', root + '/boot-server.cjs'],
        ['node-runtime/web-origin.cjs', root + '/web-origin.cjs'],
        ['node-runtime/runtime-installer.cjs', root + '/runtime-installer.cjs'],
        ['node-runtime/runtime-transactions.cjs', root + '/runtime-transactions.cjs'],
        ['node-runtime/runtime-integrity.cjs', root + '/runtime-integrity.cjs'],
        ['node-runtime/resolve-cache.cjs', root + '/resolve-cache.cjs'],
        ['node-runtime/fs-probe-cache.cjs', root + '/fs-probe-cache.cjs'],
        ['node-runtime/host-readiness.cjs', root + '/host-readiness.cjs'],
        ['node-runtime/host-readiness/package.json', root + '/host-readiness/package.json'],
        ['node-runtime/host-readiness/index.mjs', root + '/host-readiness/index.mjs'],
        ['node-runtime/host-readiness/client.js', root + '/host-readiness/client.js'],
        ['node-runtime/jitless/index.js', root + '/jitless/index.js'],
        ['node-runtime/jitless/http-lazy-undici.js', root + '/jitless/http-lazy-undici.js'],
        ['node-runtime/jitless/fetch-shim.js', root + '/jitless/fetch-shim.js'],
        ['node-runtime/jitless/selfcheck.js', root + '/jitless/selfcheck.js'],
        ['node-runtime/jitless/undici-shim.cjs', root + '/jitless/undici-shim.cjs']
      ];
      for (const entry of files) {
        await this.extractRawFile(context, entry[0], entry[1]);
      }
      const payloadDirectory = await this.prepareRuntimePayload(context);
      this.assertStartupActive();
      // Defense in depth: only the fixed DEBUG isolation root may carry this
      // fixed fault. No Want script, path or arbitrary storage string is forwarded.
      const verificationFault = BuildProfile.DEBUG &&
        parent === context.filesDir + '/reliability-verification-v1' &&
        AppStorage.get<string>('harmonyVerificationFault') === 'block-startup-js' ? 'block-startup-js' : '';
      const rawDevice = AppStorage.get<string>('harmonyDeviceType') || this.deviceType;
      const launchDeviceType = rawDevice === '2in1' || rawDevice === 'tablet' ? rawDevice : 'phone';
      const launchFile = fs.openSync(root + '/launch.json', fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
      try {
        fs.writeSync(launchFile.fd, JSON.stringify({
          coldStartId: AppStorage.get<string>('harmonyColdStartId') || '',
          deviceType: launchDeviceType,
          harmonyVerificationFault: verificationFault,
          preNodeElapsedMs: Math.max(0, systemDateTime.getUptime(systemDateTime.TimeType.STARTUP) -
            (AppStorage.get<number>('harmonyAbilityStartedAt') || 0)),
          runtimePayload: payloadDirectory + '/runtime-payload.tar.gz',
          runtimePayloadManifest: payloadDirectory + '/runtime-payload.json'
        }));
      }
      finally { fs.closeSync(launchFile); }
      this.assertStartupActive();
      probe.startNode(root, root + '/boot-server.cjs');
      this.refreshNodeStatus();
      this.schedulePolling(this.desiredPollInterval());
      this.append('Node host boot requested');
    } catch (error) {
      const failure = error as PreparationFailure;
      const osCode = failure.code;
      const fallback = typeof osCode === 'number' && Number.isSafeInteger(osCode) && osCode >= 0 ?
        'HOST_PREPARATION_FS_' + osCode : 'HOST_PREPARATION_FAILED';
      const code = AppStorage.get<boolean>('harmonyStartupTimedOut') ? 'STARTUP_TIMEOUT' :
        (this.safeCode(failure.message) || fallback);
      AppStorage.setOrCreate<string>('harmonyPreparationError', code);
      AppStorage.setOrCreate<boolean>('harmonyHostRunning', false);
      this.nodeState = 'failed';
      this.refreshInstallMetrics();
      this.append('host failed: ' + code);
    } finally {
      this.running = false;
    }
  }

  build() {
    Stack({ alignContent: Alignment.Top }) {
      Column() {
        if (this.entryUrl === '') {
          Column({ space: 10 }) {
            Text('DSH Tavern').fontSize(22).fontWeight(FontWeight.Bold).fontColor(this.systemIconColor)
            Text('正在准备运行环境；修复操作将在下次冷启动执行。').fontSize(13).fontColor(this.systemIconColor)
            Text(this.nodeState).fontSize(12).fontColor(this.systemIconColor)
            if (this.describeRuntimeError(this.runtimeInstall.errorCode || '') !== '') {
              Text(this.describeRuntimeError(this.runtimeInstall.errorCode || '')).fontSize(13).fontColor(this.systemIconColor)
            }
          }.padding({ top: 16 + this.safeTop, bottom: 16 + this.safeBottom, left: 16 + this.safeLeft, right: 16 + this.safeRight }).width('100%')
        } else {
          Web({ src: this.entryUrl, controller: this.controller, renderMode: RenderMode.SYNC_RENDER })
            .javaScriptAccess(true)
            .domStorageAccess(true)
            .databaseAccess(true)
            .fileAccess(false)
            .enableAutoFill(false)
            .zoomAccess(false)
            .multiWindowAccess(true)
            .allowWindowOpenMethod(true)
            .onWindowNew((event: OnWindowNewEvent): void => {
              const target = event.targetUrl || '';
              if (/^https:\/\//i.test(target)) {
                this.openExternalUrl(target);
              }
              event.handler.setWebController(null);
            })

            .onShowFileSelector((event: OnShowFileSelectorEvent): boolean => {
              this.chooseImport(event);
              return true;
            })
            .onLoadIntercept((event: OnLoadInterceptEvent): boolean => {
              return this.interceptHostNavigation(event.data.getRequestUrl(), event.data.isMainFrame());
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
              this.lastThemeRead = 0;
              this.hostThemeApplied = false;
              this.refreshSafeInsets(true);
              this.refreshPageTheme();
              try {
                this.controller.clearHistory();
              } catch (error) {
                // History may not exist yet during startup.
              }
            })
            .width('100%').height('100%')
        }
      }.width('100%').height('100%')
      if (this.showNativeStatus) {
        Scroll() {
          Column({ space: 8 }) {
            Text('原生版本与安装状态').fontSize(18).fontColor(this.systemIconColor).fontWeight(FontWeight.Bold)
            if (this.entryUrl !== '') {
              Button('返回酒馆').onClick(() => {
                this.showNativeStatus = false;
                this.schedulePolling(this.desiredPollInterval());
              })
            }
            Text('Node ' + (this.nativeVersions.node || 'unknown') + ' / V8 ' +
              (this.nativeVersions.v8 || 'unknown') + ' / libuv ' + (this.nativeVersions.uv || 'unknown')).fontSize(12).fontColor(this.systemIconColor)
            Text('Node：' + this.nodeState).fontSize(12).fontColor(this.systemIconColor)
            if (this.describeRuntimeError(this.runtimeInstall.errorCode || '') !== '') {
              Text(this.describeRuntimeError(this.runtimeInstall.errorCode || '')).fontSize(13).fontColor(this.systemIconColor)
            }
            Text(this.hostReport).fontSize(12).fontColor(this.systemIconColor)
            Button('复制安全摘要').onClick(() => { this.copyReport(); })
            Button('测量对话底栏').onClick(() => { this.measureBottomLayout(); })
            if (this.bottomLayoutReport !== '') { Text(this.bottomLayoutReport).fontSize(12).fontColor(this.systemIconColor) }
            Row({ space: 8 }) {
              Button(this.storageScanning ? '正在统计存储…' : '查看存储占用').enabled(!this.storageScanning && !this.storageCleaning).onClick(() => { this.measureStorageUsage(); })
              Button(this.storageCleaning ? '正在清理旧版本…' : '清理旧版本').enabled(!this.storageCleaning && !this.storageScanning).onClick(() => { this.cleanOldVersions(); })
            }
            Button(this.confirmLegacyHomeClean ? '确认删除 v1/v2 旧数据（不动 v3.6）' : '清理 v1/v2 历史数据')
              .enabled(!this.storageCleaning && !this.storageScanning)
              .onClick(() => { this.cleanLegacyHomes(); })
            if (this.storageReport !== '') { Text(this.storageReport).fontSize(12).fontColor(this.systemIconColor) }
            Row({ space: 8 }) {
              Button('下次启动重试').onClick(() => { this.requestOperation('retry'); })
              Button('下次启动回退').onClick(() => { this.requestOperation('rollback'); })
            }
            Text(this.copyStatus).fontSize(12).fontColor(this.systemIconColor)
          }.padding(16).width('100%').alignItems(HorizontalAlign.Start)
        }.height('100%').width('100%').padding({ top: this.safeTop, bottom: this.safeBottom, left: this.safeLeft, right: this.safeRight }).backgroundColor(this.hostBackground)
      }
      if (this.backupStatus !== '') {
        Column({ space: 6 }) {
          Text(this.backupStatus).fontSize(13).fontColor(this.systemIconColor)
          if (this.backupActive) { Button('取消保存').onClick(() => { this.backupWriter.cancel(); }) }
        }.padding({ top: 12, bottom: 12 + this.safeBottom, left: 12 + this.safeLeft, right: 12 + this.safeRight }).backgroundColor(this.hostBackground).align(Alignment.Bottom)
      }
    }.width('100%').height('100%')
      .backgroundColor(this.hostBackground)
      .expandSafeArea(this.freeWindowMode ? [] : [SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM, SafeAreaEdge.START, SafeAreaEdge.END])
  }
}
