// Managed DEBUG profile sidecar. Copy this file into the fixed isolated profile;
// never add it to a normal profile/bundle. It exposes no HTTP/RPC/file endpoints.
// The ArkTS BuildProfile.DEBUG gate owns copying/insertion; config.debug is a
// managed constant, not proof of the build type. This module never changes cwd.
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';

export const inject = ['llm'];
const PROVIDER = 'harmony-verification';
const MODELS = ['normal', 'fail-after-token', 'slow'];
const TEXT = ['隔离验收。', '固定正文。', '流程完成。'];
function failure(code) {
  return Object.assign(new Error(code), { code });
}
function abortError() {
  return Object.assign(failure('VERIFICATION_ABORTED'), { name: 'AbortError' });
}

function isolated(config) {
  if (
    !config ||
    !Object.hasOwn(config, 'debug') ||
    config.debug !== true ||
    Object.keys(config).some((key) => key !== 'debug')
  )
    throw failure('VERIFICATION_DEBUG_REQUIRED');
  try {
    const home = process.env.DSH_HOME;
    if (
      typeof home !== 'string' ||
      !path.isAbsolute(home) ||
      path.resolve(home) !== home ||
      realpathSync(home) !== home
    )
      throw 0;
    const namespace = path.dirname(home);
    if (
      path.basename(home) !== 'dsh-home-harmony-v2' ||
      path.basename(namespace) !== 'reliability-verification-v1' ||
      realpathSync(namespace) !== namespace
    )
      throw 0;
    const hostRoot = process.env.DSH_HOST_ROOT;
    if (hostRoot !== undefined) {
      // Embedded Node shares its process cwd with other native/Worker code.
      // Its canonical host root, not OS cwd, establishes the native namespace.
      if (
        !path.isAbsolute(hostRoot) ||
        path.resolve(hostRoot) !== hostRoot ||
        realpathSync(hostRoot) !== hostRoot ||
        path.dirname(hostRoot) !== namespace ||
        !/^host-[0-9]+$/.test(path.basename(hostRoot)) ||
        !statSync(hostRoot).isDirectory()
      )
        throw 0;
    } else {
      // Standalone local fixtures have no native host root. Keep their stricter
      // cwd check; a present but invalid HOST_ROOT must never use this fallback.
      const cwd = process.cwd();
      if (
        path.resolve(cwd) !== cwd ||
        realpathSync(cwd) !== cwd ||
        !(cwd === home || (path.dirname(cwd) === namespace && /^host-[0-9]+$/.test(path.basename(cwd))))
      )
        throw 0;
    }
    const modulePath = fileURLToPath(import.meta.url);
    if (
      modulePath !== path.join(home, 'profiles', 'harmony-tavern', 'verification-model.mjs') ||
      realpathSync(modulePath) !== modulePath
    )
      throw 0;
  } catch {
    throw failure('VERIFICATION_ISOLATION_REQUIRED');
  }
}
function metadata(id) {
  return {
    provider: PROVIDER,
    id,
    name: 'Synthetic verification ' + id,
    inputModalities: ['text'],
    defaultMaxTokens: 512,
    context: { contextWindow: 32768 },
  };
}

export function apply(ctx, config = {}) {
  isolated(config); // No registration, logging or filesystem writes before this gate.
  const lifetime = new AbortController();
  const counts = { requests: 0, active: 0, completed: 0, failed: 0, aborted: 0, chunks: 0 };
  function log() {
    // No request IDs, content, URLs, paths, exception text, credentials or timing.
    try {
      ctx.logger.info(JSON.stringify(counts));
    } catch {
      /* A logger failure cannot start model/network work. */
    }
  }
  function validate(provider, id, signal) {
    isolated(config);
    if (signal?.aborted || lifetime.signal.aborted) throw abortError();
    if (provider !== PROVIDER || !MODELS.includes(id)) throw failure('VERIFICATION_MODEL_NOT_ALLOWED');
  }
  class VerificationModel extends LlmAdapter {
    async listModels(provider) {
      validate(provider, 'normal');
      return MODELS.map(metadata);
    }
    async resolveModel(provider, id, signal) {
      validate(provider, id, signal);
      return metadata(id);
    }
    async *stream(input) {
      counts.requests++;
      counts.active++;
      log();
      let settled = false;
      const signal = input.signal ? AbortSignal.any([input.signal, lifetime.signal]) : lifetime.signal;
      try {
        validate(input.provider, input.model, signal);
        yield { type: 'block-start', index: 0, blockType: 'text' };
        for (const text of TEXT) {
          await delay(input.model === 'slow' ? 5000 : 5, undefined, { signal });
          validate(input.provider, input.model, signal);
          counts.chunks++;
          log();
          yield { type: 'text-delta', index: 0, text };
          if (input.model === 'fail-after-token') throw failure('VERIFICATION_SYNTHETIC_FAILURE');
        }
        validate(input.provider, input.model, signal);
        yield { type: 'block-end', index: 0, block: { type: 'text', text: TEXT.join('') } };
        validate(input.provider, input.model, signal);
        counts.completed++;
        settled = true;
        yield { type: 'finish', reason: { kind: 'stop' } };
      } catch (error) {
        settled = true;
        if (signal.aborted || error?.name === 'AbortError') {
          counts.aborted++;
          throw abortError();
        }
        counts.failed++;
        // Only adapter-owned fixed codes cross this boundary, never input/error text.
        throw failure(
          ['VERIFICATION_ISOLATION_REQUIRED', 'VERIFICATION_MODEL_NOT_ALLOWED'].includes(error?.code)
            ? error.code
            : 'VERIFICATION_SYNTHETIC_FAILURE',
        );
      } finally {
        if (!settled) counts.aborted++; // Consumer closed the iterator early.
        counts.active--;
        log();
      }
    }
  }
  const registration = ctx.llm.registerAdapter([PROVIDER], new VerificationModel());
  ctx.effect(() => () => {
    lifetime.abort();
    registration();
  });
  log();
}
