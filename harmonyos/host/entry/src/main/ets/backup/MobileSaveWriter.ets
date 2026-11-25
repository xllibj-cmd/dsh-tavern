import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { webview } from '@kit.ArkWeb';
import { http } from '@kit.NetworkKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';

interface SaveTransfer {
  ticket: string;
  direction: string;
  phase: string;
  filename: string;
  bytes: number;
  sha256: string;
}
interface SaveEnvelope { ok: boolean; transfer?: SaveTransfer; }

// Only the native intercepted fixed same-origin ticket route reaches this class.
// Cookies never leave native memory, enter logs, or reach the clipboard/JS.
export class MobileSaveWriter {
  private busy: boolean = false;
  private cancelled: boolean = false;
  private request: http.HttpRequest | undefined;
  private abort: (() => void) | undefined;

  cancel(): void {
    this.cancelled = true;
    this.abort?.();
    this.request?.destroy();
  }

  async save(origin: string, ticket: string, context: common.UIAbilityContext,
    progress: (message: string) => void, mode: string = 'backup'): Promise<string> {
    if (mode !== 'backup' && mode !== 'system-prompts' && mode !== 'card-archive') { throw new Error('BACKUP_INVALID_MODE'); }
    const prompts = mode === 'system-prompts';
    const archive = mode === 'card-archive';
    const maxBytes = prompts ? 1024 * 1024 : (archive ? 128 * 1024 : 50 * 1024 * 1024);
    const title = prompts ? '系统提示词' : (archive ? '静态人物卡包' : '备份');
    const suffix = prompts ? '系统提示词|.json' : (archive ? '静态DSH人物卡|.dshcard' : 'DSH存档|.dshsave');
    if (this.busy) { throw new Error('BACKUP_BUSY'); }
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) ||
      Number(origin.split(':').pop()) > 65535 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ticket)) {
      throw new Error('BACKUP_INVALID_TICKET');
    }
    this.busy = true;
    this.cancelled = false;
    let file: fs.File | undefined;
    let saved = false;
    let emptyConfirmed = false;
    try {
      const cookie = webview.WebCookieManager.fetchCookieSync(origin);
      if (cookie === '') { throw new Error('BACKUP_AUTH_REQUIRED'); }
      progress('正在校验' + title + '票据');
      this.request = http.createHttp();
      const response = await this.request.request(origin + '/api/dsh-tavern/getMobileSaveTransfer', {
        method: http.RequestMethod.POST, header: { Cookie: cookie, 'Content-Type': 'application/json' },
        extraData: JSON.stringify({ ticket }), expectDataType: http.HttpDataType.STRING,
        connectTimeout: 10000, readTimeout: 60000, usingCache: false, usingProxy: false, maxRedirects: 0,
        maxLimit: 65536
      });
      this.request.destroy(); this.request = undefined;
      if (response.responseCode !== 200 || typeof response.result !== 'string') { throw new Error('BACKUP_AUTH_REQUIRED'); }
      const envelope = JSON.parse(response.result) as SaveEnvelope;
      const info = envelope.transfer;
      const filenameMatches = info && (prompts ? info.filename === 'dsh-tavern-system-prompts.json'
        : (archive ? info.filename === 'dsh-tavern-card.dshcard' : /^[^/\\:\x00-\x1f]{1,180}\.dshsave$/.test(info.filename)));
      if (!envelope.ok || !info || info.ticket !== ticket || info.direction !== 'download' || info.phase !== 'ready' ||
        !Number.isSafeInteger(info.bytes) || info.bytes <= 0 || info.bytes > maxBytes ||
        !/^[0-9a-f]{64}$/.test(info.sha256) || !filenameMatches) {
        throw new Error('BACKUP_INVALID_TRANSFER');
      }
      if (this.cancelled) { return 'cancelled'; }
      const chooser = new picker.DocumentViewPicker(context);
      const uris = await chooser.save({ newFileNames: [info.filename], fileSuffixChoices: [suffix] });
      if (this.cancelled || uris.length !== 1) { return 'cancelled'; }
      file = fs.openSync(uris[0], fs.OpenMode.WRITE_ONLY);
      // Never silently overwrite a pre-existing nonempty document.
      if (fs.statSync(file.fd).size !== 0) { throw new Error('BACKUP_DESTINATION_NOT_EMPTY'); }
      emptyConfirmed = true;
      const md = cryptoFramework.createMd('SHA256');
      let received = 0;
      let failure = '';
      let end: () => void = () => {};
      const finished = new Promise<void>((resolve, reject) => {
        end = resolve;
        this.abort = () => reject(new Error('BACKUP_CANCELLED'));
      });
      finished.catch(() => {});
      const request = http.createHttp(); this.request = request;
      request.on('dataReceive', (chunk: ArrayBuffer) => {
        try {
          if (this.cancelled || !file || received + chunk.byteLength > info.bytes || received + chunk.byteLength > maxBytes) {
            throw new Error('BACKUP_LIMIT');
          }
          let offset = 0;
          while (offset < chunk.byteLength) {
            const count = fs.writeSync(file.fd, chunk.slice(offset));
            if (count <= 0) { throw new Error('BACKUP_WRITE_FAILED'); }
            offset += count;
          }
          md.updateSync({ data: new Uint8Array(chunk) });
          received += chunk.byteLength;
          progress('正在写入' + title + '：' + received + ' / ' + info.bytes + ' 字节');
        } catch (error) {
          failure = 'BACKUP_WRITE_FAILED'; this.abort?.(); request.destroy();
        }
      });
      request.on('dataEnd', () => end());
      const status = await request.requestInStream(origin + '/api/dsh-tavern/mobile-save/download/' + ticket, {
        method: http.RequestMethod.GET, header: { Cookie: cookie }, usingCache: false,
        usingProxy: false, maxRedirects: 0, connectTimeout: 10000, readTimeout: 60000
      });
      await finished;
      if (this.cancelled || failure !== '' || status !== 200 || received !== info.bytes) { throw new Error('BACKUP_INCOMPLETE'); }
      const actual = Array.from(md.digestSync().data).map(value => value.toString(16).padStart(2, '0')).join('');
      if (actual !== info.sha256) { throw new Error('BACKUP_INTEGRITY_FAILED'); }
      fs.fsyncSync(file.fd);
      saved = true;
      progress(archive ? '静态人物卡包已保存；文件为明文，请妥善保管' :
        (prompts ? '系统提示词已保存；文件为明文，请妥善保管' : '备份已保存；文件包含对话明文，请妥善保管'));
      return 'saved';
    } catch (error) {
      if (this.cancelled) { return 'cancelled'; }
      throw new Error('BACKUP_SAVE_FAILED');
    } finally {
      try {
        this.request?.off('dataReceive'); this.request?.off('dataEnd'); this.request?.destroy();
      } finally {
        this.request = undefined; this.abort = undefined;
        try {
          if (file) {
            try { if (emptyConfirmed && !saved) { fs.truncateSync(file.fd, 0); } }
            finally { fs.closeSync(file); }
          }
        } finally { this.busy = false; }
      }
    }
  }
}
