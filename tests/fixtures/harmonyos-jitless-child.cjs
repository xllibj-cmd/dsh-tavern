'use strict';
const { join } = require('node:path');
const { installIfNeeded } = require('./harmonyos-jitless-compat-child-helper.cjs');
const {
  runSelfCheck,
} = require('../../harmonyos/host/entry/src/main/resources/rawfile/node-runtime/jitless/selfcheck.js');

async function main() {
  const first = installIfNeeded((line) => console.error(line));
  const second = installIfNeeded();
  const check = await runSelfCheck((line) => console.error(line), { budgetMs: 8000, timeoutMs: 5000 });
  console.log(
    JSON.stringify({
      active: first.active,
      webAssembly: first.webAssembly,
      httpLazy: first.httpLazy,
      fetch: first.fetch,
      idempotent: first === second,
      selfCheck: check.status,
      failedCases: check.cases.filter((item) => item.ok !== true).map((item) => item.name),
    }),
  );
}
main().catch((error) => {
  console.error((error && error.stack) || error);
  process.exit(1);
});
