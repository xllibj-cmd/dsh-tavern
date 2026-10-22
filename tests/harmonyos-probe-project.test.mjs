import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../harmonyos/probe/', import.meta.url));
const read = (name) => readFile(path.join(project, name), 'utf8');

test('embedding lifetime: environment publication is revoked by a noncopyable scope guard before setup destruction', async () => {
  const embed = await read('entry/src/main/cpp/node_embed.cpp');
  const guard = embed.match(/class PublishedEnvironment \{([\s\S]*?)\n\};/)?.[1];
  assert.ok(guard, 'published Environment must have an RAII lifetime');
  assert.match(guard, /explicit PublishedEnvironment\(node::Environment\* environment\)/);
  assert.match(guard, /~PublishedEnvironment\(\)/);
  assert.match(guard, /PublishedEnvironment\(const PublishedEnvironment&\) = delete/);
  assert.equal((guard.match(/lock\(state\.environmentMutex\)/g) || []).length, 2);
  assert.match(guard, /state\.environment = environment/);
  assert.match(guard, /~PublishedEnvironment\(\)[\s\S]*?state\.environment = nullptr/);
  assert.match(embed, /auto setup = node::CommonEnvironmentSetup::Create[\s\S]*?PublishedEnvironment publication\(environment\);[\s\S]*?node::LoadEnvironment/);
  assert.equal((embed.match(/state\.environment =/g) || []).length, 2,
    'only the scope guard may publish or revoke the pointer');
});

test('libuv preflight owns the handshake beyond a failed join and prints OK only for zero', async () => {
  const embed = await read('entry/src/main/cpp/node_embed.cpp');
  assert.match(embed, /using Handshake = std::shared_ptr<std::atomic<bool>>/);
  assert.match(embed, /void ThreadHandshake\(void\* data\)[\s\S]*?std::unique_ptr<Handshake>/);
  assert.match(embed, /new Handshake\(handshake\)/);
  assert.match(embed, /uv_thread_create\(&probeThread, ThreadHandshake, argument\)/);
  assert.match(embed, /if \(code != 0\) delete argument/);
  assert.doesNotMatch(embed, /std::atomic<bool> handshake\{|ThreadHandshake, &handshake/);
  assert.match(embed, /code == 0 \? "OK" : uv_strerror\(code\)/);
  assert.match(embed, /Record\("uv_thread_join", UvResult\(code\)/);
  assert.match(embed, /"uv_thread_handshake", UvResult\(UV_EIO\), "failed"/);
});

test('stop lifecycle reaches a terminal state after body cleanup and cannot poison the first launch', async () => {
  const embed = await read('entry/src/main/cpp/node_embed.cpp');
  const runner = embed.match(/void\* RunNode\(void\*\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(runner);
  assert.match(runner, /RunNodeBody\(\);[\s\S]*?catch \(const std::exception& error\)[\s\S]*?if \(!failed\) Record\("node-stopped"/);
  assert.match(runner, /failed = state\.state == "failed"/);
  const stop = embed.match(/std::string StopNode\(\) \{([\s\S]*?)\n\}/)?.[1];
  assert.match(stop, /if \(state\.everStarted\)[\s\S]*?state\.stopRequested\.store\(true\)/);
  assert.match(stop, /state\.state == "starting" \|\| state\.state == "running"/);
  assert.match(stop, /state\.state = "stopping"/);
  assert.match(embed, /state\.stopRequested\.store\(false\);[\s\S]*?state\.everStarted = true/);
});

test('status freshness: reject old files before publishing paths, and hide readiness while stopping or terminal', async () => {
  const embed = await read('entry/src/main/cpp/node_embed.cpp');
  const start = embed.match(/std::string StartNode\(const std::string& root, const std::string& script\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(start);
  const rejectOldStatus = start.indexOf('lstat(statusPath.c_str(), &info)');
  const createLog = start.indexOf('open(logPath.c_str(), O_CREAT | O_EXCL');
  const publishRoot = start.indexOf('state.root.swap(rootPath)');
  const publishStatus = start.indexOf('state.statusPath.swap(statusPath)');
  assert.ok(rejectOldStatus >= 0 && rejectOldStatus < createLog);
  assert.ok(createLog < publishRoot && publishRoot < publishStatus);
  const status = embed.match(/std::string GetStatus\(\) \{([\s\S]*?)\n\}/)?.[1];
  assert.match(status, /std::lock_guard<std::mutex> lock\(state\.mutex\)/);
  assert.match(status, /state\.state == "running" && !state\.stopRequested\.load\(\)\s*\? ReadBounded\(state\.statusPath\) : ""/);
  assert.match(status, /Quote\(nodeStatus\)/);
  assert.match(embed, /state\.state = mode == "running" && state\.stopRequested\.load\(\) \? "stopping" : mode/);
  assert.match(embed, /Capture stderr diagnostics, not SIGABRT/);
  assert.doesNotMatch(embed, /(?:signal|sigaction)\s*\(\s*SIGABRT/);
});

test('host lifetime unit: extracted guards revoke on exception, serialize Stop use, and retain a late handshake', async (t) => {
  const compiler = process.env.CXX || 'clang++';
  const available = spawnSync(compiler, ['--version'], { encoding: 'utf8' });
  if (available.error?.code === 'ENOENT') {
    t.skip('host C++ compiler not installed; static contracts still run');
    return;
  }
  assert.equal(available.status, 0, available.stderr);
  const embed = await read('entry/src/main/cpp/node_embed.cpp');
  const guard = embed.match(/class PublishedEnvironment \{[\s\S]*?\n\};/)?.[0];
  const handshake = embed.match(/using Handshake = [\s\S]*?\n\}/)?.[0];
  const stateDefinition = embed.match(/struct State \{[\s\S]*?\n\};\nState state;/)?.[0];
  const quote = embed.match(/std::string Quote\(const std::string& value\) \{[\s\S]*?\n\}/)?.[0];
  const readBounded = embed.match(/std::string ReadBounded\(const std::string& path\) \{[\s\S]*?\n\}/)?.[0];
  const getStatus = embed.match(/std::string GetStatus\(\) \{[\s\S]*?\n\}/)?.[0];
  const uvResult = embed.match(/std::string UvResult\(int code\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(guard && handshake && stateDefinition && quote && readBounded && getStatus && uvResult);
  const directory = await mkdtemp(path.join(tmpdir(), 'dsh-embed-lifetime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'lifetime.cpp');
  const report = path.join(directory, 'node-status.json');
  await writeFile(report, '{"url":"http://127.0.0.1:1234","report":{}}');
  const executable = path.join(directory, process.platform === 'win32' ? 'lifetime.exe' : 'lifetime');
  // Only these actual C++ helpers are extracted. No Node/OHOS execution is claimed.
  await writeFile(source, `
#include <atomic>
#include <cassert>
#include <chrono>
#include <fstream>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
namespace node { struct Environment {}; }
${stateDefinition}
${guard}
${handshake}
${quote}
${readBounded}
${getStatus}
int strerrorCalls = 0;
const char* uv_strerror(int) { ++strerrorCalls; return "injected libuv error"; }
${uvResult}
struct Owner {
    node::Environment environment;
    ~Owner() { assert(state.environment == nullptr); }
};
int main(int argc, char** argv) {
    assert(argc == 2);
    assert(UvResult(0) == "code=0 OK" && strerrorCalls == 0);
    assert(UvResult(-11) == "code=-11 injected libuv error" && strerrorCalls == 1);
    // The owner outlives publication, including stack unwinding after publish.
    try {
        Owner owner;
        PublishedEnvironment publication(&owner.environment);
        assert(state.environment == &owner.environment);
        throw std::runtime_error("injected after publication");
    } catch (const std::runtime_error&) {}
    assert(state.environment == nullptr);
    {
        Owner owner;
        std::atomic<bool> locked{false}, release{false};
        std::thread stopper, releaser;
        {
            PublishedEnvironment publication(&owner.environment);
            stopper = std::thread([&] {
                std::lock_guard<std::mutex> lock(state.environmentMutex);
                assert(state.environment == &owner.environment);
                locked.store(true);
                while (!release.load()) std::this_thread::yield();
                assert(state.environment == &owner.environment);
            });
            while (!locked.load()) std::this_thread::yield();
            releaser = std::thread([&] {
                std::this_thread::sleep_for(std::chrono::milliseconds(5));
                release.store(true);
            });
            // Destruction must wait until the simulated Stop user releases its lock.
        }
        stopper.join(); releaser.join();
        assert(state.environment == nullptr);
    }
    // Simulate returning after join failure before the callback has even run.
    auto creator = std::make_shared<std::atomic<bool>>(false);
    std::weak_ptr<std::atomic<bool>> observer = creator;
    auto* argument = new Handshake(creator);
    std::atomic<bool> releaseCallback{false};
    std::thread late([&] {
        while (!releaseCallback.load()) std::this_thread::yield();
        ThreadHandshake(argument);
    });
    creator.reset();
    assert(!observer.expired());
    releaseCallback.store(true);
    late.join();
    assert(observer.expired()); // Callback also releases its heap-owned argument.
    state.statusPath = argv[1];
    const std::string emptyStatus = "\\\"nodeStatus\\\":\\\"\\\"";
    for (const std::string mode : {"not-started", "starting", "stopping", "stopped", "failed"}) {
        state.state = mode;
        assert(GetStatus().find(emptyStatus) != std::string::npos);
    }
    state.state = "running";
    assert(GetStatus().find(emptyStatus) == std::string::npos);
    state.stopRequested.store(true);
    assert(GetStatus().find(emptyStatus) != std::string::npos);
}
`);
  const built = spawnSync(compiler, ['-std=c++17', '-pthread',
    source, '-o', executable], { encoding: 'utf8', timeout: 30000 });
  assert.equal(built.status, 0, `${built.error || ''}\n${built.stderr}`);
  const result = spawnSync(executable, [report], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, `${result.error || ''}\n${result.stderr}`);
});

test('project contract: imports real arm64 OHOS libnode and isolates Node headers from Harmony NAPI', async () => {
  const cmake = await read('entry/src/main/cpp/CMakeLists.txt');
  assert.match(cmake, /add_library\(ohos_node SHARED IMPORTED\)/);
  assert.match(cmake, /libnode\.so\.137/);
  assert.match(cmake, /set_source_files_properties\(node_embed\.cpp/);
  assert.doesNotMatch(cmake, /node_stub|include_directories\(/);
  const module = JSON.parse(await read('entry/src/main/module.json5'));
  assert.deepEqual(module.module.requestPermissions.map(p => p.name), ['ohos.permission.INTERNET']);
  assert.equal(module.module.extensionAbilities, undefined);
});

test('embedding contract: captures libuv thread return codes before Node initialization and prevents restart', async () => {
  const embed = await read('entry/src/main/cpp/node_embed.cpp');
  assert.match(embed, /uv_thread_create/);
  assert.match(embed, /uv_strerror/);
  assert.match(embed, /InitializeOncePerProcess/);
  assert.match(embed, /kNoFlags/);
  assert.match(embed, /SetProcessExitHandler/);
  assert.match(embed, /--jitless/);
  assert.match(embed, /127\.0\.0\.1/);
  assert.match(embed, /everStarted/);
  assert.doesNotMatch(embed, /native_api\.h/);
  const napi = await read('entry/src/main/cpp/napi_init.cpp');
  assert.match(napi, /native_api\.h/);
  assert.doesNotMatch(napi, /#include\s+["<]node\.h/);
});

test('runtime preparation fails explicitly when real pinned assets are absent', async (t) => {
  const empty = await mkdtemp(path.join(tmpdir(), 'dsh-missing-runtime-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [path.join(project, 'tools/prepare-runtime.mjs')], {
    env: { ...process.env, DSH_PROBE_RUNTIME_DIR: empty }, encoding: 'utf8', timeout: 10000
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /RUNTIME_ASSET_MISSING/);
  assert.doesNotMatch(result.stdout, /ready|passed|成功/i);
});

test('runtime preparation lock pins upstream version and both download SHA-256 values', async () => {
  const lock = JSON.parse(await read('runtime.lock.json'));
  assert.equal(lock.nodeVersion, '24.2.0');
  for (const entry of [lock.library, lock.headers]) {
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
    assert.match(entry.url, /^https:\/\//);
  }
  assert.equal(lock.library.sha256, '4e54acc71660486c9fe55cba2d378de97ec696e11b527f773c6b4bfb1ac29fef');
});

test('signing credentials stay local and builds preserve an existing local profile', async () => {
  assert.match(await read('.gitignore'), /^\/build-profile\.json5$/m);
  assert.match(await read('build-profile.template.json5'), /"signingConfigs": \[\]/);
  const build = await read('tools/build.mjs');
  assert.match(build, /COPYFILE_EXCL/);
  assert.match(build, /build-profile\.template\.json5/);
});

test('packaged native library does not embed workstation absolute library paths', async () => {
  const cmake = await read('entry/src/main/cpp/CMakeLists.txt');
  assert.match(cmake, /BUILD_WITH_INSTALL_RPATH TRUE/);
  assert.match(cmake, /INSTALL_RPATH "\$ORIGIN"/);
});
