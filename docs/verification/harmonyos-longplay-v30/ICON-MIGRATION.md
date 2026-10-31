# V30 鸿蒙品牌图标迁移

日期：2026-10-31。仅资产迁移；没有修改 app.json5、module.json5、build-profile 或签名/版本配置，没有读取密钥、提交、推送、操作设备或打开未知归档。

## 源图核对与选择

- **实际采用**：`docs/assets/brand/dsh-tavern-app-icon.svg`，512×512、viewBox 0 0 200 200。三杯碰杯、彩色装饰、米色底 `#fbf3e4`；SHA-256 `76052b8b52a5351fa240d2320f6a26bfec2bde37d83184e8dbabdff35a3a72f1`。原版配套 `dsh-tavern-app-icon-512.png` 已查看，作为品牌视觉对照。
- `tavern-plugin/lib/client-assets/logo.svg`：同一三杯品牌，但为客户端缩小显示调整了构图、线宽和细节，不是上面 SVG 的逐字副本。SHA-256 `4bd68f2732b88c51eeed3bd406f4632541fbbc02c653662fbc6522286e28f96f`。`bin/build-tavern-client.mjs` 的 `assembleTavernClient()` 将它嵌入客户端品牌资源。本次不重画、不拼接两个版本。
- **桌面真实配置也已核对**：现有本地参考源码 `output/harmonyos-toolchain/reference-dsh-harmonyos-pc/desktop-upstream/apps/desktop/scripts/electron-builder-config.mjs`，productName 是 `DeepSeek Harness`；mac.icon 指向 `resources/icon-macos.png`，win.icon 指向 `resources/icon-windows.png`，extraResources 将后者复制为 `icon.png`。`src/main.ts` 的 applicationIconPath 在开发时使用 icon-windows.png、发布时使用 resources/icon.png。该 Windows PNG 已查看，实际是 **DeepSeek 鲸鱼**，不是 DSH Tavern 三杯品牌，因此没有移入酒馆。以上仅代表这份本地参考桌面源码，不声明已核验机器上某个已安装桌面包。
- 迁移前 AppScope、entry 的 foreground/background 和 entry/startIcon 都是同一张 **1×1 RGB PNG**；SHA-256 `079a3f9b4a549997874e06798233ced96fee7cf8902ace429ad9872a61b581ea`。测试明确排除此占位图；不是只检查文件名。

## 资源和真实引用链

原有配置保持不动：

```text
AppScope/app.json5 app.icon -> $media:layered_image
entry/src/main/module.json5 EntryAbility.icon -> $media:layered_image
两处 layered_image.json -> $media:foreground + $media:background
EntryAbility.startWindowIcon -> $media:startIcon
```

以下两个目录的 foreground/background 位图、矢量来源、预览均逐字节一致，防止 entry 遮蔽 AppScope 时变回默认图：

```text
harmonyos/host/AppScope/resources/base/media/
harmonyos/host/entry/src/main/resources/base/media/
```

每个目录含：

| 文件 | 用途 |
| --- | --- |
| foreground.png | layered_image 实际使用的 512×512 RGBA 透明前景 |
| background.png | layered_image 实际使用的 512×512 RGBA 不透明米色背景 |
| foreground_source.svg | 保留源图全部前景路径的转换输入；与 PNG 不同资源名，避免同名异格式冲突 |
| background_source.svg | 纯色背景转换输入 |
| icon_preview.png | 两层直接合成的方形 PNG 预览，不额外预切圆角 |
| icon_preview_circle.png | 两层合成后圆形裁切的 PNG 预览，圆外透明 |

entry 目录另有 `startIcon.png`，与 `icon_preview.png` 完全相同，消除启动时旧占位图。已有 layered_image.json 不需要改动。

## 转换与安全区

只去掉原图的圆角米色背景矩形，将剩余原始 SVG 路径整体包在 `translate(32 32) scale(0.68)` 中。米色改为单独的满幅背景，让系统负责最终轮廓，而不是把圆角矩形再嵌入圆形。图形、颜色、线条和相互位置不变；没有 AI 生成、字体、外部图像或远程资源。

以画布中心 (256,256)、半径 160px 的圆作为本次**保守工程安全区**，不将其表述为所有系统/动效的官方保证。最终非零 alpha 像素包围盒为 x=122..370、y=130..381，最远像素中心半径 156.9921px；绘制像素 24,092，完全透明像素 238,052。即使圆形裁切也不触及品牌图形。最初 0.70 倍转换最大半径 161.2964px，被测试拒绝，随后缩至 0.68 倍。

转换工具是本机现有 Playwright + Google Chrome 无头 Canvas：只加载内存 data: SVG，阻断页面网络请求，临时浏览器资料不读取用户资料。这里是已有资产的格式转换，不调用图像生成工具。以下从仓库根目录重现转换（Chrome 渲染器升级可能改变 PNG 编码；变更后须重新检查预览和测试哈希）：

```sh
cd '/Users/xlibj/Documents/DSH Tavern'
node --input-type=module <<'JS'
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
const dirs = [
  'harmonyos/host/AppScope/resources/base/media/',
  'harmonyos/host/entry/src/main/resources/base/media/',
];
const original = readFileSync('docs/assets/brand/dsh-tavern-app-icon.svg', 'utf8');
const rect = '<rect x="0" y="0" width="200" height="200" rx="44" fill="#fbf3e4"/>';
if (!original.includes(rect)) throw new Error('Brand source changed; review before converting');
const foreground = original.replace(rect, '<g transform="translate(32 32) scale(0.68)">')
  .replace('</svg>', '</g></svg>') + '\n';
const background = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 200 200"><rect width="200" height="200" fill="#fbf3e4"/></svg>\n';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, args: ['--disable-background-networking'],
});
try {
  const page = await browser.newPage();
  await page.route('**/*', request => request.abort());
  const outputs = await page.evaluate(async ({ foreground, background }) => {
    const load = async svg => {
      const image = new Image();
      image.src = 'data:image/svg+xml;base64,' + btoa(svg);
      await image.decode();
      return image;
    };
    const fg = await load(foreground), bg = await load(background), result = {};
    for (const name of ['foreground', 'background', 'icon_preview', 'icon_preview_circle']) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 512;
      const ctx = canvas.getContext('2d');
      if (name === 'icon_preview_circle') {
        ctx.beginPath(); ctx.arc(256, 256, 256, 0, Math.PI * 2); ctx.clip();
      }
      if (name !== 'foreground') ctx.drawImage(bg, 0, 0);
      if (name !== 'background') ctx.drawImage(fg, 0, 0);
      result[name] = canvas.toDataURL('image/png').split(',')[1];
    }
    return result;
  }, { foreground, background });
  for (const dir of dirs) {
    writeFileSync(dir + 'foreground_source.svg', foreground);
    writeFileSync(dir + 'background_source.svg', background);
    for (const [name, data] of Object.entries(outputs)) {
      writeFileSync(dir + name + '.png', Buffer.from(data, 'base64'));
    }
  }
  writeFileSync(dirs[1] + 'startIcon.png', Buffer.from(outputs.icon_preview, 'base64'));
} finally { await browser.close(); }
JS
```

## 测试、视觉检查和边界

测试文件：`tests/harmonyos-icon-migration.test.mjs`。无额外图像测试依赖；直接解析 PNG 的 IDAT / RGBA / scanline filter，验证尺寸、透明像素和安全区。

执行命令（`/private/tmp/dsh-v30-transaction-runtime-path` 是记录 SDK root 的**文本文件**，不是 SDK 目录）：

```sh
cd '/Users/xlibj/Documents/DSH Tavern'
root=$(cat /private/tmp/dsh-v30-transaction-runtime-path)
DSH_BOOT_MODULE="$root/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js" \
  node bin/test-tavern.mjs tests/harmonyos-icon-migration.test.mjs
```

红：添加测试、尚未替换图标时，1 test / 1 fail，断言 `foreground must not be the original 1x1 placeholder`。安全区检查再捕获初版缩放的越界。绿：最终 1 test / 1 pass / 0 fail。没有运行全量测试。

测试覆盖真实 app / HOME ability / layered_image / startWindowIcon 引用、两资源作用域逐字节一致、原 SVG SHA 和前景原始路径一致性、已视觉检查 PNG 的固定 SHA、512×512 RGBA、透明前景、米色背景每个像素、保守圆形安全区、启动图与合成图一致性。固定 PNG SHA 防止只替换 provenance SVG 却仍引用无关位图。

最终导出 SHA-256（两作用域相同）：

```text
foreground.png          2ed76f942410cae0f6d253d9f65a44a57bd0dc0bf6d277a1637dc4707b2da4e4
background.png          0c793d5b71071d1b7d0312a5ef9e98807a232610b17d6cdbd8890558e0b121de
icon_preview.png        5505bce61e201c0cef2a3962ba6ba7f74168bb1c897ede2742e3201782696017
icon_preview_circle.png 933bcc156cd384d4d2ed1f1b32f214e629d94a3c6f30416b5274c5908df3d006
startIcon.png           5505bce61e201c0cef2a3962ba6ba7f74168bb1c897ede2742e3201782696017
```

已逐张打开原版品牌 PNG、桌面鲸鱼 PNG、最终透明前景、方形合成和圆形合成预览：三杯/装饰完整，品牌色一致，没有白色不透明前景方块或裁断。预览位置：

- `/Users/xlibj/Documents/DSH Tavern/harmonyos/host/entry/src/main/resources/base/media/icon_preview.png`
- `/Users/xlibj/Documents/DSH Tavern/harmonyos/host/entry/src/main/resources/base/media/icon_preview_circle.png`
- `/Users/xlibj/Documents/DSH Tavern/harmonyos/host/entry/src/main/resources/base/media/foreground.png`

本子任务只证明源码资源引用链、图像数据与本地视觉预览；未构建 HAP，未检查设备桌面缓存、设备启动窗口或系统动态裁切效果。构建/签名/安装与主代理接线任务独立。
