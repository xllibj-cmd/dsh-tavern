import test from 'node:test'
import assert from 'node:assert/strict'
import { assertHostPageBytecode } from '../harmonyos/host/tools/verify-host-bytecode.mjs'
const functions = ['aboutToAppear','initialRender','startHost'].map(name => '.function any &entry.src.main.ets.pages.Index&.#~@0>#' + name + '(any a0) <static> {').join('\n')
test('native artifact gate rejects an empty Index module even when its record exists', () => {
  assert.throws(() => assertHostPageBytecode('.record &entry.src.main.ets.pages.Index& {}\n.function any &entry.src.main.ets.pages.Index&.func_main_0(any a0) { returnundefined }'), {code:'HOST_PAGE_BYTECODE_MISSING'})
  assert.equal(assertHostPageBytecode(functions).status,'passed')
  assert.throws(() => assertHostPageBytecode(functions.replace('#startHost(', '#unrelated(')), {code:'HOST_PAGE_BYTECODE_MISSING'})
})
