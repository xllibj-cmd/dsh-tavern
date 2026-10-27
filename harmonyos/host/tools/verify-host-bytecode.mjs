#!/usr/bin/env node
// Public build artifacts only: no signing configuration, key or profile access.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
export function assertHostPageBytecode(disassembly) {
  for (const name of ['aboutToAppear', 'initialRender', 'startHost']) {
    const line = disassembly.split('\n').find(line => line.startsWith('.function ') && line.includes('&entry.src.main.ets.pages.Index&.') && line.includes('#' + name + '('))
    if (!line) throw Object.assign(new Error('HOST_PAGE_BYTECODE_MISSING_' + name), { code: 'HOST_PAGE_BYTECODE_MISSING' })
  }
  return { status: 'passed', requiredFunctions: ['aboutToAppear', 'initialRender', 'startHost'] }
}
export function verifyHostBytecode(hap, disassembler) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'dsh-host-abc-'))
  try {
    const bytes = execFileSync('python3', ['-c', `import sys,zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
 entries=[i for i in z.infolist() if i.filename=='ets/modules.abc']
 assert len(entries)==1 and 0<entries[0].file_size<=10*1024*1024, 'Invalid bytecode entry'
 sys.stdout.buffer.write(z.read(entries[0]))`, hap], { maxBuffer: 10 * 1024 * 1024, timeout: 30000 })
    const binary = path.join(temporary, 'modules.abc'), output = path.join(temporary, 'modules.pa')
    writeFileSync(binary, bytes)
    execFileSync(disassembler, [binary, output], { timeout: 30000 })
    return assertHostPageBytecode(readFileSync(output, 'utf8'))
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: verify-host-bytecode.mjs HAP ARK_DISASM')
    console.log(JSON.stringify(verifyHostBytecode(process.argv[2], process.argv[3])))
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
