'use strict';

/**
 * 下载任务持久账本 + 缓存接线 + 只读诊断/确认清理测试。
 * 纯 Node（node:test），不依赖 Electron / 网络：下载响应全部用注入的 global.fetch 假响应。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const dl = require('../src/main/download-ledger');
const { MediaCache } = require('../src/main/cache');
const diag = require('../src/main/library-diagnostics');
const { createCommandHandler } = require('../src/main/commands');

const ROOT = path.join(os.tmpdir(), `nekofm-download-ledger-test-${process.pid}`);
let seq = 0;
function newDir(name) {
  seq += 1;
  const dir = path.join(ROOT, `${String(seq).padStart(2, '0')}-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
after(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* 忽略 */ } });

const clone = (v) => JSON.parse(JSON.stringify(v));

function rawTasks(dir, tasks) {
  const file = dl.ledgerPathFor(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: dl.LEDGER_VERSION, savedAt: 1, tasks }), 'utf8');
  return file;
}

function task(key, status, over = {}) {
  return {
    key, status, name: `名-${key}`, artist: `手-${key}`, source: 'local',
    attempts: 1, bytes: 10, error: '', startedAt: 100, updatedAt: 100, finishedAt: 0, ...over,
  };
}

function readRaw(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listDirFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? listDirFiles(p).map((x) => path.join(d.name, x)) : [d.name];
  });
}

function audioResponse(size) {
  const buf = Buffer.alloc(size);
  buf.write('ID3', 0, 'ascii');
  return new Response(buf, { status: 200, headers: { 'content-type': 'audio/mpeg', 'content-length': String(size) } });
}

const realFetch = global.fetch;
after(() => { global.fetch = realFetch; });

// ------------------------------------------------------------ 账本单元

test('账本生命周期：pending 落盘 → ok/failed → 新实例把遗留 pending 恢复为 interrupted，attempts 递增', () => {
  const dir = newDir('lifecycle');
  const file = dl.ledgerPathFor(dir);
  assert.equal(file, path.join(dir, 'ledger', 'downloads.json'));
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'x\u0000y']) assert.equal(dl.safeKey(bad), false);
  assert.equal(dl.safeKey('netease:123'), true);

  const led = new dl.DownloadLedger({ dir, now: () => 1000 });
  led.load();
  assert.equal(fs.existsSync(file), false, '账本不存在时 load 只读，不创建目录/文件');

  const started = led.start('k1', { name: '第一首', artist: '甲', source: 'netease' });
  assert.equal(started.status, 'pending');
  assert.equal(started.attempts, 1);
  let raw = readRaw(file);
  assert.equal(raw.v, 1);
  assert.equal(raw.tasks.length, 1);
  assert.equal(raw.tasks[0].status, 'pending');
  assert.equal(raw.tasks[0].name, '第一首');
  assert.equal(raw.tasks[0].startedAt, 1000);

  led.start('k1', { name: '第一首（重试）' });
  raw = readRaw(file);
  assert.equal(raw.tasks[0].attempts, 2);
  assert.equal(raw.tasks[0].status, 'pending');

  const failed = led.fail('k1', 'e'.repeat(900), { bytes: 123 });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.attempts, 2);
  assert.equal(failed.bytes, 123);
  assert.equal(failed.error.length, 500);
  raw = readRaw(file);
  assert.equal(raw.tasks[0].status, 'failed');
  assert.equal(raw.tasks[0].error.length, 500);

  // 另一首只 start 不结束：模拟进程在下载中途退出
  led.start('k2', { name: '未完成' });
  const next = new dl.DownloadLedger({ dir, now: () => 3000 });
  next.load();
  const recovered = next.tasks.get('k2');
  assert.equal(recovered.status, 'interrupted');
  assert.match(recovered.error, /不会自动续传/);
  assert.equal(recovered.finishedAt, 3000);
  assert.equal(recovered.attempts, 1);
  raw = readRaw(file);
  assert.equal(raw.tasks.find((t) => t.key === 'k2').status, 'interrupted', '恢复结果已写回磁盘');
  assert.equal(raw.tasks.find((t) => t.key === 'k1').status, 'failed', '别的终态记录不受影响');

  const retry = next.start('k2', { name: '未完成' });
  assert.equal(retry.attempts, 2, '同一 key 真实重试累计 attempts');
  assert.equal(retry.status, 'pending');
  const ok = next.succeed('k2', { bytes: 5000 });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.error, '');
  assert.equal(ok.bytes, 5000);
  assert.equal(next.list({ status: 'ok' }).total, 1);
  assert.equal(next.list().counts.total, 2);
  assert.equal(next.list().counts.ok, 1);
  assert.equal(next.list().counts.failed, 1);

  // 写入失败被隔离：只记日志，不向下载路径抛异常
  const blocker = path.join(dir, 'not-a-dir');
  fs.writeFileSync(blocker, 'x', 'utf8');
  const logs = [];
  const bad = new dl.DownloadLedger({ dir: blocker, log: (...a) => logs.push(a.join(' ')) });
  assert.doesNotThrow(() => bad.start('k', {}));
  assert.doesNotThrow(() => bad.succeed('k', { bytes: 1 }));
  assert.ok(logs.some((l) => /写入失败|失败/.test(l)));
});

test('readLedgerFile：缺失/损坏/格式错误都如实报告；坏条目与重复键计入 ignored，重复保留后者', () => {
  const dir = newDir('read-ledger');
  const missing = dl.readLedgerFile(dl.ledgerPathFor(dir));
  assert.equal(missing.ok, true);
  assert.equal(missing.missing, true);
  assert.deepEqual(missing.tasks, []);

  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, '{oops', 'utf8');
  let r = dl.readLedgerFile(badFile);
  assert.equal(r.ok, false);
  assert.equal(r.corrupt, true);
  assert.equal(fs.readFileSync(badFile, 'utf8'), '{oops', '读取不修复/不改写');

  const shape = path.join(dir, 'shape.json');
  fs.writeFileSync(shape, JSON.stringify({ v: 1, tasks: 'not-array' }), 'utf8');
  r = dl.readLedgerFile(shape);
  assert.equal(r.ok, false);
  assert.equal(r.corrupt, true);

  const mixed = path.join(dir, 'mixed.json');
  fs.writeFileSync(mixed, JSON.stringify({ v: 1, tasks: [
    task('dup', 'failed', { attempts: 1 }), task('dup', 'ok', { attempts: 2 }),
    task('../escape', 'ok'), task('badstatus', 'weird'), null,
  ] }), 'utf8');
  r = dl.readLedgerFile(mixed);
  assert.equal(r.ok, true);
  assert.equal(r.ignored, 4);
  assert.equal(r.tasks.length, 1);
  assert.equal(r.tasks[0].key, 'dup');
  assert.equal(r.tasks[0].status, 'ok');
  assert.equal(r.tasks[0].attempts, 2);
});

test('diagnoseDownloads：只读分组（pending 仅 active 才算 pending），损坏账本单列 ledgerCorrupt，不改文件', () => {
  const dir = newDir('diagnose');
  const file = rawTasks(dir, [
    task('activeP', 'pending', { bytes: 10, updatedAt: 10 }),
    task('staleP', 'pending', { bytes: 20, updatedAt: 20 }),
    task('okA', 'ok', { bytes: 30, updatedAt: 30, finishedAt: 35 }),
    task('failB', 'failed', { bytes: 40, updatedAt: 40, error: 'boom' }),
    task('intrC', 'interrupted', { bytes: 50, updatedAt: 50, error: 'gone' }),
  ]);
  fs.writeFileSync(path.join(dir, 'activeP.part'), Buffer.alloc(100, 1));
  fs.writeFileSync(path.join(dir, 'staleP.part'), Buffer.alloc(5, 2));
  const before = fs.readFileSync(file, 'utf8');
  const mtime = fs.statSync(file).mtimeMs;
  const ledgerFiles = fs.readdirSync(path.dirname(file)).sort();

  const d = dl.diagnoseDownloads(dir, { activeKeys: ['activeP'], cap: 50 });
  assert.deepEqual(d.counts, { total: 5, pending: 1, ok: 1, failed: 1, interrupted: 2 });
  assert.deepEqual(d.rawCounts, { pending: 2, ok: 1, failed: 1, interrupted: 1 });
  assert.equal(d.ledger.valid, true);
  assert.equal(d.ledger.readOnly, true);
  assert.equal(d.ledger.present, true);
  assert.equal(d.ledger.missing, false);
  assert.equal(d.ledger.path, file);
  assert.equal(d.groups.pending.count, 1);
  assert.equal(d.groups.pending.items[0].key, 'activeP');
  assert.equal(d.groups.pending.items[0].active, true);
  assert.equal(d.groups.pending.items[0].recordedStatus, 'pending');
  assert.equal(d.groups.pending.items[0].bytes, 100, 'active pending 以实际 .part 大小补足字节');
  assert.equal(d.groups.pending.items[0].partPresent, true);
  assert.equal(d.groups.failed.count, 1);
  assert.equal(d.groups.failed.items[0].error, 'boom');
  assert.equal(d.groups.interrupted.count, 2);
  const stale = d.groups.interrupted.items.find((x) => x.key === 'staleP');
  assert.equal(stale.active, false);
  assert.equal(stale.recordedStatus, 'pending');
  assert.equal(stale.bytes, 20);
  assert.equal(stale.partBytes, 5);
  assert.equal(stale.partPresent, true);
  assert.ok(!d.groups.failed.items.some((x) => x.key === 'okA'), 'ok 只计数不列为问题');
  assert.equal(d.groups.ledgerCorrupt.count, 0);

  assert.equal(fs.readFileSync(file, 'utf8'), before, '诊断不改写账本（不把 pending 持久恢复）');
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ledgerFiles);

  // 不存在的目录：只读报告 missing，不创建任何东西
  const ghost = path.join(dir, 'ghost');
  const dm = dl.diagnoseDownloads(ghost, { activeKeys: [] });
  assert.equal(dm.ledger.missing, true);
  assert.equal(dm.ledger.present, false);
  assert.equal(dm.counts.total, 0);
  assert.equal(fs.existsSync(ghost), false);

  // 损坏账本：原文件原封不动，ledgerCorrupt=1
  const corruptDir = newDir('diagnose-corrupt');
  const cf = dl.ledgerPathFor(corruptDir);
  fs.mkdirSync(path.dirname(cf), { recursive: true });
  fs.writeFileSync(cf, '{broken', 'utf8');
  const dc = dl.diagnoseDownloads(corruptDir, { activeKeys: ['x'] });
  assert.equal(dc.ledger.valid, false);
  assert.equal(dc.ledger.present, true);
  assert.match(dc.ledger.error, /./);
  assert.equal(dc.groups.ledgerCorrupt.count, 1);
  assert.equal(dc.groups.ledgerCorrupt.items[0].status, 'corrupt');
  assert.equal(dc.groups.ledgerCorrupt.items[0].path, cf);
  assert.equal(dc.counts.total, 0);
  assert.equal(fs.readFileSync(cf, 'utf8'), '{broken');
});

// ------------------------------------------------------------ 清理

test('cleanupDownloadTasks：预览只读；执行必须显式 dryRun:false+匹配令牌；保护 active pending，只清账本不删音频/残片', () => {
  const dir = newDir('cleanup');
  const ledgerFile = rawTasks(dir, [
    task('okA', 'ok', { bytes: 30, updatedAt: 100, finishedAt: 105 }),
    task('failedB', 'failed', { bytes: 40, updatedAt: 200, error: 'HTTP 500', attempts: 2 }),
    task('failedF', 'failed', { bytes: 45, updatedAt: 250, error: 'timeout' }),
    task('interruptedC', 'interrupted', { bytes: 50, updatedAt: 300, error: '上次未完成' }),
    task('activeD', 'pending', { bytes: 60, updatedAt: 400, attempts: 3 }),
    task('staleE', 'pending', { bytes: 70, updatedAt: 500, attempts: 2 }),
  ]);
  for (const key of ['okA', 'failedB', 'failedF', 'interruptedC', 'activeD', 'staleE']) {
    fs.writeFileSync(path.join(dir, key + '.bin'), 'BIN-' + key);
    fs.writeFileSync(path.join(dir, key + '.part'), 'PART-' + key);
  }
  const before = fs.readFileSync(ledgerFile, 'utf8');
  const opts = { dir, activeKeys: ['activeD'] };

  const pv = dl.cleanupDownloadTasks(opts);
  assert.equal(pv.ok, true);
  assert.equal(pv.dryRun, true);
  assert.equal(pv.count, 4);
  assert.deepEqual(pv.byStatus, { failed: 2, interrupted: 2 });
  assert.deepEqual(pv.candidates.map((c) => c.key), ['failedB', 'failedF', 'interruptedC', 'staleE']);
  assert.ok(!pv.candidates.some((c) => c.key === 'activeD' || c.key === 'okA'));
  assert.equal(pv.candidates.find((c) => c.key === 'staleE').status, 'interrupted');
  assert.equal(pv.candidates.find((c) => c.key === 'staleE').recordedStatus, 'pending');
  assert.match(pv.confirmToken, /^[0-9a-f]{64}$/);
  assert.equal(fs.readFileSync(ledgerFile, 'utf8'), before, '预览不改账本');

  // 各种拒绝路径：都不改文件
  for (const bad of [
    { ...opts, dryRun: false },
    { ...opts, dryRun: false, confirmToken: '0'.repeat(64) },
    { ...opts, dryRun: false, confirmToken: pv.confirmToken, statuses: ['pending', 'failed'] },
    { ...opts, statuses: ['pending'] },
    { ...opts, statuses: [] },
    { ...opts, keys: 'failedB' },
  ]) {
    const r = dl.cleanupDownloadTasks(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.removed, 0);
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), before);
  }

  // keys 进一步缩小候选，令牌只绑定这些候选
  const pvKeys = dl.cleanupDownloadTasks({ ...opts, keys: ['failedF', 'nope'] });
  assert.equal(pvKeys.ok, true);
  assert.deepEqual(pvKeys.candidates.map((c) => c.key), ['failedF']);
  assert.notEqual(pvKeys.confirmToken, pv.confirmToken);
  assert.equal(fs.readFileSync(ledgerFile, 'utf8'), before);

  // 确认执行默认范围
  const live = new dl.DownloadLedger({ dir, now: () => 9999 });
  // 注意：不能在预览与确认之间用新实例 load()——真实启动恢复会把 stale pending 写回为 interrupted，
  // 那是任务状态发生变化，旧令牌理应失效。这里保持磁盘未变，直到确认清理完成后再由 reload 刷新实例。
  const done = dl.cleanupDownloadTasks({ ...opts, dryRun: false, confirmToken: pv.confirmToken, ledger: live });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.dryRun, false);
  assert.equal(done.removed, 4);
  assert.equal(done.count, 4);
  assert.equal(done.remaining, 2);
  assert.deepEqual(readRaw(ledgerFile).tasks.map((t) => t.key).sort(), ['activeD', 'okA']);
  assert.deepEqual(live.list().tasks.map((t) => t.key).sort(), ['activeD', 'okA'], '传入的 ledger 实例已 reload');
  assert.equal(live.list().counts.pending, 1);
  assert.equal(live.list().counts.ok, 1);
  for (const key of ['okA', 'failedB', 'failedF', 'interruptedC', 'activeD', 'staleE']) {
    assert.equal(fs.readFileSync(path.join(dir, key + '.bin'), 'utf8'), 'BIN-' + key, '.bin 不被清理');
    assert.equal(fs.readFileSync(path.join(dir, key + '.part'), 'utf8'), 'PART-' + key, '.part 不被下载账本清理');
  }

  // ok 只在显式 statuses 包含时才会被清理
  const pvOk = dl.cleanupDownloadTasks({ dir, activeKeys: ['activeD'], statuses: ['ok'] });
  assert.equal(pvOk.ok, true);
  assert.deepEqual(pvOk.candidates.map((c) => c.key), ['okA']);
  const doneOk = dl.cleanupDownloadTasks({ dir, activeKeys: ['activeD'], statuses: ['ok'], dryRun: false, confirmToken: pvOk.confirmToken });
  assert.equal(doneOk.ok, true);
  assert.equal(doneOk.removed, 1);
  assert.deepEqual(readRaw(ledgerFile).tasks.map((t) => t.key), ['activeD']);
  assert.equal(fs.existsSync(path.join(dir, 'okA.bin')), true);
  // 唯一剩下的 active pending 永不在任何候选里
  const pvAll = dl.cleanupDownloadTasks({ dir, activeKeys: ['activeD'], statuses: ['ok', 'failed', 'interrupted'] });
  assert.equal(pvAll.ok, true);
  assert.equal(pvAll.count, 0);
  assert.equal(readRaw(ledgerFile).tasks[0].status, 'pending');

  // 损坏账本拒绝清理
  const corruptDir = newDir('cleanup-corrupt');
  const cf = dl.ledgerPathFor(corruptDir);
  fs.mkdirSync(path.dirname(cf), { recursive: true });
  fs.writeFileSync(cf, '{broken', 'utf8');
  const rc = dl.cleanupDownloadTasks({ dir: corruptDir, dryRun: false, confirmToken: 'x' });
  assert.equal(rc.ok, false);
  assert.equal(rc.code, 'LEDGER_CORRUPT');
  assert.equal(fs.readFileSync(cf, 'utf8'), '{broken');
});

// ------------------------------------------------------------ MediaCache 接线

test('MediaCache.put：成功/失败/重试逐次记账；命中已有缓存不重记；remove 后 ok 历史仍保留', async () => {
  const dir = newDir('cache-put');
  const cache = new MediaCache({ dir, enabled: true, log: () => {} });
  cache.init();
  try {
    global.fetch = async () => audioResponse(6000);
    const r = await cache.put('k_ok', 'http://example.invalid/a.mp3', { name: '歌', artist: '手', source: 'netease' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.size, 6000);
    assert.equal(fs.existsSync(r.file), true);
    let list = cache.listDownloads();
    assert.equal(list.ok, true);
    assert.equal(list.readOnly, true);
    assert.deepEqual(list.counts, { total: 1, pending: 0, ok: 1, failed: 0, interrupted: 0 });
    let rec = list.tasks[0];
    assert.equal(rec.key, 'k_ok');
    assert.equal(rec.status, 'ok');
    assert.equal(rec.bytes, 6000);
    assert.equal(rec.attempts, 1);
    assert.equal(rec.error, '');
    assert.equal(rec.name, '歌');
    assert.equal(rec.artist, '手');
    assert.equal(rec.source, 'netease');
    assert.ok(rec.startedAt > 0 && rec.finishedAt >= rec.startedAt);
    let disk = readRaw(dl.ledgerPathFor(dir));
    assert.equal(disk.tasks[0].status, 'ok');

    global.fetch = async () => { throw new Error('should not refetch cached key'); };
    const again = await cache.put('k_ok', 'http://example.invalid/a.mp3', { name: '歌', artist: '手', source: 'netease' });
    assert.deepEqual(again, { ok: true, cached: true, skipped: 'already' });
    assert.equal(disk.tasks[0].attempts, 1);
    assert.equal(cache.listDownloads().tasks[0].attempts, 1, '缓存命中不增加 attempts');

    global.fetch = async () => new Response('nope', { status: 500, headers: { 'content-type': 'text/plain' } });
    const bad = await cache.put('k_retry', 'http://example.invalid/b.mp3', { name: '重试歌' });
    assert.equal(bad.ok, false);
    assert.match(bad.msg, /HTTP 500/);
    assert.equal(fs.existsSync(path.join(dir, 'k_retry.bin')), false);
    list = cache.listDownloads({ status: 'failed' });
    assert.equal(list.total, 1);
    rec = list.tasks[0];
    assert.equal(rec.key, 'k_retry');
    assert.equal(rec.status, 'failed');
    assert.equal(rec.attempts, 1);
    assert.equal(rec.bytes, 0);
    assert.match(rec.error, /HTTP 500/);
    assert.equal(rec.finishedAt > 0, true);

    global.fetch = async () => audioResponse(7000);
    const retry = await cache.put('k_retry', 'http://example.invalid/b.mp3', { name: '重试歌' });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.size, 7000);
    list = cache.listDownloads();
    assert.deepEqual(list.counts, { total: 2, pending: 0, ok: 2, failed: 0, interrupted: 0 });
    rec = list.tasks.find((t) => t.key === 'k_retry');
    assert.equal(rec.status, 'ok');
    assert.equal(rec.attempts, 2);
    assert.equal(rec.bytes, 7000);
    assert.equal(rec.error, '');
    assert.equal(list.tasks.find((t) => t.key === 'k_ok').bytes, 6000, '其它任务记录不受影响');

    // 用户删除缓存音频：账本 ok 历史保留（是历史，不是坏条目）
    const rm = cache.remove('k_ok');
    assert.equal(rm.ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'k_ok.bin')), false);
    list = cache.listDownloads();
    assert.deepEqual(list.counts, { total: 2, pending: 0, ok: 2, failed: 0, interrupted: 0 });
    assert.equal(list.tasks.find((t) => t.key === 'k_ok').status, 'ok');
    assert.deepEqual(clone(list.tasks.find((t) => t.key === 'k_retry')).bytes, 7000);
  } finally {
    global.fetch = realFetch;
  }
});

test('MediaCache：in-flight 重复 put 不重复记账；禁用缓存的实例 init 也会恢复遗留 pending → interrupted', async () => {
  const dir = newDir('cache-inflight');
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  let p1 = null;
  const cache = new MediaCache({ dir, enabled: true, log: () => {} });
  cache.init();
  try {
    global.fetch = async () => { await gate; return audioResponse(5000); };
    p1 = cache.put('k_slow', 'http://example.invalid/slow.mp3', { name: '慢歌' });
    await new Promise((resolve) => setImmediate(resolve));
    const mid = cache.listDownloads();
    assert.deepEqual(mid.counts, { total: 1, pending: 1, ok: 0, failed: 0, interrupted: 0 });
    assert.equal(mid.tasks[0].status, 'pending');
    assert.equal(mid.tasks[0].attempts, 1);
    const diskMid = readRaw(dl.ledgerPathFor(dir));
    assert.equal(diskMid.tasks[0].status, 'pending', '下载一开始就落盘 pending，供崩溃后恢复');

    const dup = await cache.put('k_slow', 'http://example.invalid/slow.mp3', { name: '慢歌' });
    assert.deepEqual(dup, { ok: true, cached: true, skipped: 'in-flight' });
    assert.equal(cache.listDownloads().tasks[0].attempts, 1, 'in-flight 跳过不增加 attempts');
    assert.equal(cache._active.has('k_slow'), true);
    release();
    const done = await p1;
    assert.equal(done.ok, true, JSON.stringify(done));
    p1 = null;
    const fin = cache.listDownloads();
    assert.deepEqual(fin.counts, { total: 1, pending: 0, ok: 1, failed: 0, interrupted: 0 });
    assert.equal(fin.tasks[0].attempts, 1);
    assert.equal(fin.tasks[0].bytes, 5000);
    assert.equal(cache._active.size, 0);
  } finally {
    if (release) release();
    if (p1) await p1.catch(() => {});
    global.fetch = realFetch;
  }

  // 新进程启动时账本里还是 pending → init 即使 cache disabled 也先恢复为 interrupted
  const dir2 = newDir('cache-disabled-recover');
  const file2 = rawTasks(dir2, [task('left', 'pending', { bytes: 12, updatedAt: 50, startedAt: 50 })]);
  global.fetch = async () => { throw new Error('disabled cache must not fetch'); };
  try {
    const disabled = new MediaCache({ dir: dir2, enabled: false, log: () => {} });
    disabled.init();
    const rec = readRaw(file2).tasks[0];
    assert.equal(rec.status, 'interrupted');
    assert.match(rec.error, /不会自动续传/);
    assert.equal(disabled.listDownloads().counts.interrupted, 1);
    assert.equal(disabled.listDownloads().counts.pending, 0);
    const put = await disabled.put('x', 'http://example.invalid/x.mp3');
    assert.equal(put.ok, false);
    assert.equal(put.msg, 'cache disabled');
    assert.equal(readRaw(file2).tasks.length, 1, '禁用缓存不会新增下载记录');
  } finally {
    global.fetch = realFetch;
  }
});

// ------------------------------------------------------------ 诊断接线 / 命令层

test('library-diagnostics：下载失败/中断进入统一只读诊断，scope=downloads；不混入旧残渣清理', () => {
  const dir = newDir('diagnostics-cache');
  const file = rawTasks(dir, [
    task('okA', 'ok', { bytes: 30, updatedAt: 30, finishedAt: 31 }),
    task('failB', 'failed', { bytes: 40, updatedAt: 40, error: 'HTTP 500' }),
    task('intrC', 'interrupted', { bytes: 50, updatedAt: 50, error: '上次未完成' }),
  ]);
  const before = fs.readFileSync(file, 'utf8');
  const cache = diag.diagnoseCache(dir, { activeKeys: [] });
  assert.equal(cache.downloads.ledger.valid, true);
  assert.deepEqual(cache.downloads.counts, { total: 3, pending: 0, ok: 1, failed: 1, interrupted: 1 });
  assert.equal(cache.downloads.groups.failed.count, 1);
  assert.equal(cache.downloads.groups.interrupted.count, 1);
  const lib = diag.diagnoseLibrary({ cacheDir: dir, tracks: [], issues: [], references: [], activeKeys: [] });
  const dlGroups = lib.summary.groups.filter((g) => g.scope === 'downloads');
  assert.deepEqual(dlGroups.map((g) => g.name).sort(), ['failed', 'interrupted']);
  assert.equal(dlGroups.find((g) => g.name === 'failed').count, 1);
  assert.equal(lib.readOnly, true);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  // 旧残渣清理只认缓存/本地目录类别，不认识 ledger，候选/预览不会碰账本
  const pv = diag.cleanupResidue({ cacheDir: dir, localDir: path.join(dir, 'local'), dryRun: true });
  assert.equal(pv.ok, true);
  assert.ok(!pv.candidates.some((c) => String(c.path || '').includes('downloads.json')));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('命令层：listDownloads / cleanupDownloadTasks 透传参数（清理默认仅预览）', async () => {
  const calls = [];
  const listResult = { ok: true, readOnly: true, total: 0, counts: {}, tasks: [] };
  const cleanupResult = { ok: true, dryRun: true };
  const engine = {
    listDownloads(o) { calls.push(['list', o]); return listResult; },
    cleanupDownloadTasks(o) { calls.push(['cleanup', o]); return o.dryRun === false ? { ok: true, dryRun: false } : cleanupResult; },
  };
  const handler = createCommandHandler({ engine });
  const r1 = await handler({ action: 'listDownloads', status: 'failed', limit: 5, offset: 2 });
  assert.equal(r1, listResult);
  assert.deepEqual(calls[0], ['list', { status: 'failed', limit: 5, offset: 2 }]);

  const r2 = await handler({ action: 'cleanupDownloadTasks' });
  assert.equal(r2, cleanupResult);
  assert.deepEqual(calls[1], ['cleanup', { dryRun: true, statuses: undefined, keys: undefined, confirmToken: undefined }]);

  const r3 = await handler({ action: 'cleanupDownloadTasks', dryRun: false, statuses: ['ok', 'failed'], keys: ['a'], confirmToken: 'tok' });
  assert.equal(r3.dryRun, false);
  assert.deepEqual(calls[2], ['cleanup', { dryRun: false, statuses: ['ok', 'failed'], keys: ['a'], confirmToken: 'tok' }]);
});
