// 守门：异步 spawn()/fork() 返回的子进程必须挂 error 监听。ENOENT 是异步事件，外层 try/catch 捕不到；
// 没有监听时 Node 把它当未捕获异常，整个宿主进程随之退出——鸿蒙上就是无痕迹闪退
// （v82「点 Google 登录即闪退」即此形态：spawn('xdg-open') 后直接 unref）。
//
// 用法：node bin/check-child-process-error-listener.mjs [--window <lines>] [--root <dir>]
// 判定窗口：调用行本身 + 其后 N 行（默认 40）内出现 <child>.on/once('error')，或 await 形态的 execFile。
// 有违规时列出位置并以 1 退出。启发式有意保守，命中后请人工复核再处理。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const root = path.resolve(option('--root', fileURLToPath(new URL('..', import.meta.url))));
const window = Number(option('--window', '40'));
if (!Number.isSafeInteger(window) || window < 1 || window > 400) throw new Error('invalid --window');

const SCAN_ROOTS = [
  'bin',
  'tavern-plugin/lib',
  'tavern-plugin/packages',
  'tavern-plugin/src',
  'harmonyos/host/entry/src/main/resources/rawfile/node-runtime',
  'harmonyos/host/tools',
  '.github/scripts',
];
const SKIP_DIRS = new Set(['node_modules', 'vendor', 'tests', 'test', '__tests__', 'docs', 'output', '.git', 'build']);
// 压缩后的客户端 bundle 与 vendor 字节不审查（源码在 src/client/**）。
const SKIP_FILE = (file) => /(^|\/)client\.js$/.test(file) || /\.map$/.test(file) || /\.d\.ts$/.test(file);
const SPAWN = /(\w+)\s*=\s*(await\s+)?(spawn|fork)\(/;
const AWAIT_EXEC_FILE = /await\s+(?:\w+\.)?execFile\(/;
const LISTENER = (name) =>
  new RegExp(
    '(?:' + name + '|child|proc|ps|worker|cp|runner|target|supervisor)\\.(?:on|once)\\(\\s*[\\"\']error[\\"\']',
  );
const COMMENT = /^\s*\/\//;

const files = [];
(function walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(file);
      continue;
    }
    if (/\.(js|mjs|cjs)$/.test(entry.name) && !SKIP_FILE(file)) files.push(file);
  }
})(root);

const violations = [];
let checked = 0;
for (const file of files) {
  if (!SCAN_ROOTS.some((dir) => file.startsWith(path.join(root, dir) + path.sep))) continue;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    if (COMMENT.test(line) || AWAIT_EXEC_FILE.test(line)) return;
    const match = line.match(SPAWN);
    if (!match) return;
    checked += 1;
    const scope = lines.slice(index, index + 1 + window).join('\n');
    if (LISTENER(match[1]).test(scope)) return;
    violations.push(`${path.relative(root, file)}:${index + 1}  ${line.trim().slice(0, 100)}`);
  });
}

for (const violation of violations) console.error('missing error listener: ' + violation);
console.log(
  `child-process error-listener audit: ${checked} spawn/fork sites checked, ${violations.length} without a listener`,
);
process.exit(violations.length ? 1 : 0);
