// 守门：宿主代码的 catch 块不能为空。吞掉异常等于闪退零线索（v84 崩溃兜底、v86 可观测化都为此）。
// 清理/磁盘类失败应收集进已有返回值的 errors 数组（随 report.storageCleanup 进 node-status.json），
// 真正可忽略的失败写一行注释说明原因——块内有注释即视为有意忽略，不报。
//
// 用法：node bin/check-empty-catch.mjs [--root <dir>]
// 范围：harmonyos/host 下的 .js/.mjs/.cjs（排除构建产物、oh_modules、runtime-payload 与 tests）。
// 判定用 acorn 解析 AST（项目依赖；独立环境先 `npm install --no-save acorn`），不用正则扫描，
// 以免正则字面量里的引号把后续代码吞掉造成漏报。有违规时列出位置并以 1 退出。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let acorn;
try {
  acorn = require('acorn');
} catch {
  console.error(
    'empty-catch audit needs acorn (a project dependency): run the workspace install, or install it elsewhere and point NODE_PATH at its node_modules',
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const root = path.resolve(option('--root', fileURLToPath(new URL('..', import.meta.url))));

const SCAN_ROOT = path.join(root, 'harmonyos', 'host');
const SKIP_DIRS = new Set([
  'node_modules',
  'oh_modules',
  'build',
  'tests',
  'test',
  '__tests__',
  'runtime-payload',
  '.git',
  'output',
]);
const SKIP_FILE = (file) => /\.map$/.test(file) || /\.d\.ts$/.test(file);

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
})(SCAN_ROOT);

function parseWithComments(source, preferModule) {
  const comments = [];
  const base = { ecmaVersion: 'latest', locations: true, allowHashBang: true, onComment: comments };
  const order = preferModule ? ['module', 'script'] : ['script', 'module'];
  let lastError;
  for (const sourceType of order) {
    try {
      return { ast: acorn.parse(source, { ...base, sourceType }), comments };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function collectCatchClauses(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectCatchClauses(item, out);
    return;
  }
  if (typeof node.type !== 'string') return;
  if (node.type === 'CatchClause') out.push(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    collectCatchClauses(node[key], out);
  }
}

const violations = [];
const unparsable = [];
let checked = 0;
for (const file of files) {
  const source = fs.readFileSync(file, 'utf8');
  let ast;
  let comments;
  try {
    ({ ast, comments } = parseWithComments(source, !/\.cjs$/.test(file)));
  } catch (error) {
    unparsable.push(`${path.relative(root, file)}: ${error.message}`);
    continue;
  }
  const clauses = [];
  collectCatchClauses(ast, clauses);
  for (const clause of clauses) {
    checked += 1;
    const body = clause.body;
    if (body.body.length > 0) continue;
    const annotated = comments.some((comment) => comment.start > body.start && comment.end < body.end);
    if (!annotated) violations.push(`${path.relative(root, file)}:${body.loc.start.line}  catch {}`);
  }
}

for (const violation of violations) console.error('empty catch: ' + violation);
for (const item of unparsable) console.error('unparsable: ' + item);
console.log(
  `empty-catch audit: ${checked} catch blocks checked in ${files.length} files, ${violations.length} empty, ${unparsable.length} unparsable`,
);
process.exit(violations.length > 0 || unparsable.length > 0 ? 1 : 0);
