import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDesk } from '../lib/database.js';
import { initialize, activatePolicy } from '../lib/policy/activate.js';
import { installRelay, openRelay } from '../lib/relay/hub.js';
import { stage, cancel, sweep } from '../lib/dispatch/stage.js';
import { dispatch } from '../lib/dispatch/handoff.js';
import { settle } from '../lib/dispatch/closeout.js';
import { reroute, previewReroute, routeComparison } from '../lib/dispatch/reroute.js';
import { auditDesk } from '../lib/journal/audit.js';
import { exportEvidence, examineEvidence } from '../lib/journal/evidence.js';
import { policyIdentity, quotaStatus, requestStatus, readEventPage } from '../lib/journal/inspect.js';
import { signDocument, verifyDocument } from '../lib/signature.js';
import { readPermit } from '../lib/dispatch/protocol.js';
import { digest } from '../lib/format.js';
import { normalizeRequest } from '../lib/intake/batch.js';
import { projectForRoute } from '../lib/intake/profile.js';
import { code, identities, request, route, signedProof, signedResult, start, tms } from './setup.js';

function twoRouteSetup(t, { backupChanges = {}, commonChanges = {}, durable = false, sharedWitness = false } = {}) {
  const keys = identities();
  const root = durable ? mkdtempSync(join(tmpdir(), 'egress-reroute-')) : null;
  const db = openDesk(root ? join(root, 'desk.sqlite') : ':memory:');
  const relay = openRelay(root ? join(root, 'relay.sqlite') : ':memory:');
  const common = route(keys.witness, {
    id: 'analysis', zone: 'plant-a', purpose: 'forecast',
    endpoint: 'trend.example.invalid', pin: digest('common-spki'),
    fields: [
      { name: 'heat', use: 'rounded', places: 1 },
      { name: 'pressure', use: 'copy', places: 0 }
    ],
    dailyBytes: 10000, permitMinutes: 30, maxSampleAgeMinutes: 60,
    ...commonChanges
  });
  const backupKey = sharedWitness ? keys.witness : keys.extra;
  const backup = route(backupKey, {
    id: 'backup', zone: 'plant-a', purpose: 'forecast',
    endpoint: 'backup.example.invalid', pin: digest('backup-spki'),
    fields: [{ name: 'heat', use: 'rounded', places: 0 }],
    dailyBytes: 5000, permitMinutes: 30, maxSampleAgeMinutes: 120,
    ...backupChanges
  });
  initialize(db, { issuerKey: keys.desk.publicKey }, start);
  activatePolicy(db, { version: 1, routes: [common, backup] }, start);
  installRelay(relay, { issuerKey: keys.desk.publicKey, witnessKey: keys.witness.publicKey });
  t.after(() => {
    db.close();
    relay.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  return { db, relay, keys, common, backup, root, path: root ? join(root, 'desk.sqlite') : ':memory:' };
}

function channelProof(ctx, { id, line, version, payloadHash, at = tms(250), channel, key }) {
  return signDocument('channel', {
    id, route: line.id, version, payloadHash, endpoint: line.endpoint, port: line.port,
    pin: line.pin, tls: '1.3', verified: true, observedAt: at, channel: channel ?? digest(id + ':' + line.id)
  }, key.privateKey);
}

function resultFor(ctx, packet, key, at = tms(260)) {
  return signedResult(ctx, packet, 'delivered', at, {}, key);
}

function routeIds(quota) {
  return Object.fromEntries(quota.routes.map(row => [row.id, row]));
}

test('改派预检只给结论不写库；正式改派按原排队顺位迁移并保留额度占有', t => {
  const ctx = twoRouteSetup(t);
  const reqA = request('batch-a');
  const reqB = request('batch-b', {
    measurements: [{ sensor: 'furnace-b', at: start, metrics: { heat: 70.24, pressure: 20.1, local: 9 } }]
  });
  const ra = stage(ctx.db, reqA, tms(50));
  const rb = stage(ctx.db, reqB, tms(60));
  const plan = { from: 'analysis', to: 'backup', requests: [reqA, reqB] };

  const preview = previewReroute(ctx.db, plan, tms(190));
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.accepted.map(item => item.id), ['batch-a', 'batch-b']);
  assert.deepEqual(preview.accepted.map(item => item.queuePosition), [1, 2]);
  assert.equal(preview.accepted[0].removed.join(','), 'local,pressure');
  assert.equal(quotaStatus(ctx.db, tms(191)).routes.find(r => r.id === 'analysis').used, ra.bytes + rb.bytes);
  assert.equal(quotaStatus(ctx.db, tms(191)).routes.find(r => r.id === 'backup').used, 0);
  assert.equal(requestStatus(ctx.db, 'batch-a', tms(192)).route, 'analysis');

  const result = reroute(ctx.db, plan, tms(200));
  assert.equal(result.replayed, false);
  assert.deepEqual(result.accepted.map(item => item.id), ['batch-a', 'batch-b']);
  assert.deepEqual(result.accepted.map(item => item.queuePosition), [1, 2]);
  assert.deepEqual(result.accepted.map(item => item.priorityAt), [tms(50), tms(60)]);
  assert.equal(result.declined.length, 0);
  assert.equal(result.summary.accepted, 2);
  assert.equal(result.summary.movedBytes, result.accepted.reduce((sum, item) => sum + item.bytes, 0));

  const a = requestStatus(ctx.db, 'batch-a', tms(201));
  const b = requestStatus(ctx.db, 'batch-b', tms(201));
  assert.equal(a.route, 'backup');
  assert.equal(a.version, 1);
  assert.equal(a.state, 'reserved');
  assert.equal(a.payloadHash, result.accepted[0].payloadHash);
  assert.notEqual(a.payloadHash, ra.payloadHash);
  assert.equal(a.charged, a.bytes);
  assert.equal(b.route, 'backup');
  assert.equal(b.payloadHash, result.accepted[1].payloadHash);

  const quota = routeIds(quotaStatus(ctx.db, tms(202)));
  assert.equal(quota.analysis.used, 0);
  assert.equal(quota.backup.used, result.summary.movedBytes);
  assert.equal(quota.backup.available, ctx.backup.dailyBytes - result.summary.movedBytes);

  const trailA = readEventPage(ctx.db, { id: 'batch-a' });
  assert.deepEqual(trailA.entries.map(e => e.kind), ['reserved', 'rerouted']);
  assert.equal(trailA.entries.at(-1).detail.queuePosition, 1);
  assert.equal(trailA.entries.at(-1).detail.previous.route, 'analysis');

  const again = reroute(ctx.db, plan, tms(203));
  assert.equal(again.replayed, true);
  assert.deepEqual(again.accepted.map(item => item.id), ['batch-a', 'batch-b']);
  assert.equal(auditDesk(ctx.db).ok, true);
});

test('备用线路不获准必需指标或额度不足时，按顺位逐笔给出未承接原因且不移动该行', t => {
  const ctx = twoRouteSetup(t, {
    backupChanges: { fields: [{ name: 'pressure', use: 'copy', places: 0 }] }
  });
  const reqA = request('batch-a');
  const ra = stage(ctx.db, reqA, tms(50));
  const result = reroute(ctx.db, { from: 'analysis', to: 'backup', requests: [reqA] }, tms(200));
  assert.deepEqual(result.accepted, []);
  assert.equal(result.declined.length, 1);
  assert.equal(result.declined[0].id, 'batch-a');
  assert.equal(result.declined[0].code, 'required_forbidden');
  assert.match(result.declined[0].message, /heat/);
  const after = requestStatus(ctx.db, 'batch-a', tms(201));
  assert.equal(after.route, 'analysis');
  assert.equal(after.state, 'reserved');
  assert.equal(after.charged, ra.bytes);
  assert.equal(quotaStatus(ctx.db, tms(202)).routes.find(r => r.id === 'backup').used, 0);
  const report = routeComparison(ctx.db, { from: 'analysis', to: 'backup' }, tms(203));
  assert.deepEqual(report.buckets.notAccepted.map(item => [item.id, item.category, item.decline.code]),
    [['batch-a', 'not_accepted', 'required_forbidden']]);
  assert.equal(auditDesk(ctx.db).ok, true);
});

test('额度只够最早一笔时保留先到顺位，后到旧预留以 quota_exceeded 未承接', t => {
  const backupShape = {
    id: 'backup', zone: 'plant-a', purpose: 'forecast',
    fields: [{ name: 'heat', use: 'rounded', places: 0 }],
    startMinute: 480, endMinute: 720, permitMinutes: 30, maxSampleAgeMinutes: 120
  };
  const sizeA = projectForRoute(normalizeRequest(request('batch-a')), backupShape, tms(1)).bytes;
  const ctx = twoRouteSetup(t, { backupChanges: { dailyBytes: sizeA + 10 } });
  const reqA = request('batch-a');
  const reqB = request('batch-b', {
    measurements: [{ sensor: 'furnace-b', at: start, metrics: { heat: 70.24, pressure: 20.1 } }]
  });
  const ra = stage(ctx.db, reqA, tms(50));
  const rb = stage(ctx.db, reqB, tms(60));
  const result = reroute(ctx.db, { from: 'analysis', to: 'backup', requests: [reqA, reqB] }, tms(200));
  assert.deepEqual(result.accepted.map(item => item.id), ['batch-a']);
  assert.equal(result.accepted[0].queuePosition, 1);
  assert.equal(result.declined[0].id, 'batch-b');
  assert.equal(result.declined[0].code, 'quota_exceeded');
  assert.equal(result.declined[0].queuePosition, 2);
  assert.equal(result.declined[0].neededBytes, result.accepted[0].bytes);
  assert.equal(result.declined[0].availableBytes, 10);
  assert.equal(requestStatus(ctx.db, 'batch-a', tms(201)).route, 'backup');
  const b = requestStatus(ctx.db, 'batch-b', tms(201));
  assert.equal(b.route, 'analysis');
  assert.equal(b.state, 'reserved');
  assert.equal(b.charged, rb.bytes);
  const quota = routeIds(quotaStatus(ctx.db, tms(202)));
  assert.equal(quota.backup.used, result.accepted[0].bytes);
  assert.equal(quota.analysis.used, rb.bytes);
  // 已承接额度不被普通新申请抢走：剩余 10 字节无法承接任何真实批次
  const intruder = request('intruder', { route: 'backup' });
  assert.throws(() => stage(ctx.db, intruder, tms(210)), code('quota_exceeded'));
  assert.equal(quotaStatus(ctx.db, tms(211)).routes.find(r => r.id === 'backup').used, result.accepted[0].bytes);
  assert.equal(auditDesk(ctx.db).ok, true);
});

test('默认整线改派只移动未发出预留，已签出批次留在原线', t => {
  const ctx = twoRouteSetup(t);
  const a = stage(ctx.db, request('batch-a'), tms(50));
  const b = stage(ctx.db, request('batch-b'), tms(60));
  const c = stage(ctx.db, request('batch-c'), tms(70));
  const proofC = signedProof({ ...ctx, line: ctx.common }, c);
  dispatch(ctx.db, 'batch-c', proofC, ctx.keys.desk.privateKey, tms(110));

  const result = reroute(ctx.db, { from: 'analysis', to: 'backup' }, tms(200));
  assert.deepEqual(result.accepted.map(item => item.id).sort(), ['batch-a', 'batch-b']);
  assert.deepEqual(result.accepted.map(item => item.queuePosition), [1, 2]);
  assert.equal(result.declined.length, 0);
  assert.equal(requestStatus(ctx.db, 'batch-c', tms(201)).route, 'analysis');
  assert.equal(requestStatus(ctx.db, 'batch-c', tms(201)).state, 'departed');
  const quota = routeIds(quotaStatus(ctx.db, tms(202)));
  assert.equal(quota.analysis.used, c.bytes);
  assert.equal(quota.backup.used, result.summary.movedBytes);
  assert.equal(auditDesk(ctx.db).ok, true);
});

test('改派后新见证与许可绑定备线；旧线证据不能领取；原线晚到结果仍按原线归账', t => {
  const ctx = twoRouteSetup(t);
  ctx.line = ctx.common;
  const reqA = request('batch-a');
  const reqB = request('batch-b');
  const ra = stage(ctx.db, reqA, tms(50));
  const rb = stage(ctx.db, reqB, tms(60));
  const rc = stage(ctx.db, request('batch-c'), tms(70));
  const newOnBackup = stage(ctx.db, request('new-backup', { route: 'backup' }), tms(80));
  const proofC = signedProof(ctx, rc, tms(100));
  const packetC = dispatch(ctx.db, 'batch-c', proofC, ctx.keys.desk.privateKey, tms(110));

  const rerouted = reroute(ctx.db, { from: 'analysis', to: 'backup', requests: [reqA, reqB] }, tms(200));
  const aDecision = rerouted.accepted.find(item => item.id === 'batch-a');

  // 改派后、原线结果到达前：对照报告显示原线尚待查证
  let report = routeComparison(ctx.db, { from: 'analysis', to: 'backup' }, tms(210));
  assert.deepEqual(report.buckets.sourcePending.map(item => item.id), ['batch-c']);
  assert.deepEqual(report.buckets.continued.map(item => [item.id, item.category]).sort(),
    [['batch-a', 'rerouted_waiting'], ['batch-b', 'rerouted_waiting']]);
  assert.deepEqual(report.buckets.ordinary.map(item => item.id), ['new-backup']);

  // 旧线路、旧载荷摘要的见证在备线身份下被拒（不同见证者 → bad_signature；同见证者则 wrong_binding）
  const oldProofA = signedProof(ctx, ra, tms(220), { channel: digest('old-a') });
  assert.throws(() => dispatch(ctx.db, 'batch-a', oldProofA, ctx.keys.desk.privateKey, tms(230)),
    error => ['bad_signature', 'wrong_binding'].includes(error.code));

  // 备线见证（备线独立见证身份）+ 新载荷摘要 → 签出备线许可，载荷按备线字段最小化
  const proofA = channelProof(ctx, {
    id: 'batch-a', line: ctx.backup, version: aDecision.version, payloadHash: aDecision.payloadHash,
    at: tms(240), channel: digest('backup-channel-a'), key: ctx.keys.extra
  });
  const packetA = dispatch(ctx.db, 'batch-a', proofA, ctx.keys.desk.privateKey, tms(250));
  assert.equal(packetA.permit.body.route, 'backup');
  assert.equal(packetA.permit.body.version, 1);
  assert.equal(packetA.permit.body.payloadHash, aDecision.payloadHash);
  assert.equal(packetA.permit.body.endpoint, ctx.backup.endpoint);
  assert.deepEqual(packetA.payload.samples[0].metrics, { heat: 87 });
  assert.equal(verifyDocument('permit', packetA.permit, ctx.keys.desk.publicKey, readPermit).id, 'batch-a');

  // 备线结果归账与独立证据核验
  const receiptA = resultFor(ctx, packetA, ctx.keys.extra, tms(260));
  const settledA = settle(ctx.db, 'batch-a', receiptA, tms(270));
  assert.equal(settledA.state, 'delivered');
  assert.equal(settledA.charged, aDecision.bytes);
  const trust = policyIdentity(ctx.db, 1);
  const provenA = exportEvidence(ctx.db, 'batch-a');
  assert.deepEqual(examineEvidence(provenA, trust),
    { id: 'batch-a', observation: 'delivered', charged: aDecision.bytes, observedAt: tms(260) });

  // 原线已签出批次的结果在改派后才送到：仍按原策略/原线路/原见证归账
  const lateC = signedResult(ctx, packetC, 'delivered', tms(400));
  const settledC = settle(ctx.db, 'batch-c', lateC, tms(450));
  assert.equal(settledC.state, 'delivered');
  assert.equal(settledC.charged, rc.bytes);
  const provenC = exportEvidence(ctx.db, 'batch-c');
  assert.equal(examineEvidence(provenC, trust).observation, 'delivered');

  report = routeComparison(ctx.db, { from: 'analysis', to: 'backup' }, tms(460));
  assert.deepEqual(report.buckets.sourcePending, []);
  assert.deepEqual(report.buckets.sourceSettled.map(item => [item.id, item.route, item.state]),
    [['batch-c', 'analysis', 'delivered']]);
  const continued = Object.fromEntries(report.buckets.continued.map(item => [item.id, item.category]));
  assert.equal(continued['batch-a'], 'continued_settled');
  assert.equal(continued['batch-b'], 'rerouted_waiting');
  const routes = Object.fromEntries(report.routes.map(r => [r.id, r]));
  assert.equal(routes.analysis.used, rc.bytes);
  const bDecision = rerouted.accepted.find(item => item.id === 'batch-b');
  assert.equal(routes.backup.used, newOnBackup.bytes + aDecision.bytes + bDecision.bytes);
  assert.equal(auditDesk(ctx.db).ok, true);
});

test('CLI 提供 reroute 与 route-compare，失败计划返回结构化错误和非零退出', async t => {
  const ctx = twoRouteSetup(t, { durable: true });
  const reqA = request('batch-a');
  stage(ctx.db, reqA, tms(50));
  const planPath = join(ctx.root, 'reroute-plan.json');
  writeFileSync(planPath, JSON.stringify({ from: 'analysis', to: 'backup', requests: [reqA] }));

  const cliPath = fileURLToPath(new URL('../bin/egress.js', import.meta.url));
  const runCli = args => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
    const chunks = { stdout: '', stderr: '' };
    for (const key of Object.keys(chunks)) {
      child[key].setEncoding('utf8').on('data', chunk => { chunks[key] += chunk; });
    }
    child.on('error', reject);
    child.on('close', status => resolve({ status, ...chunks }));
  });

  const ok = await runCli(['reroute', '--db', ctx.path, '--input', planPath, '--now', String(tms(200))]);
  assert.equal(ok.status, 0, ok.stderr);
  const body = JSON.parse(ok.stdout);
  assert.equal(body.accepted.map(item => item.id).join(','), 'batch-a');
  assert.equal(body.declined.length, 0);

  const comparePath = join(ctx.root, 'compare.json');
  writeFileSync(comparePath, JSON.stringify({ from: 'analysis', to: 'backup' }));
  const cmp = await runCli(['route-compare', '--db', ctx.path, '--input', comparePath, '--now', String(tms(210))]);
  assert.equal(cmp.status, 0, cmp.stderr);
  const report = JSON.parse(cmp.stdout);
  assert.equal(report.routes.some(r => r.id === 'backup'), true);
  assert.equal(report.buckets.continued[0].id, 'batch-a');

  const badPath = join(ctx.root, 'bad-plan.json');
  writeFileSync(badPath, JSON.stringify({ from: 'analysis', to: 'ghost', requests: [reqA] }));
  const bad = await runCli(['reassign', '--db', ctx.path, '--input', badPath, '--now', String(tms(220))]);
  assert.equal(bad.status, 1);
  const errorLine = bad.stderr.split('\n').find(line => line.startsWith('{'));
  assert.equal(JSON.parse(errorLine).code, 'blocked_route');
});

test('改派后的预留仍可撤销或逾期归档，事件投影与审计保持一致', t => {
  const ctx = twoRouteSetup(t, { backupChanges: { permitMinutes: 1 } });
  const reqA = request('batch-a');
  const reqB = request('batch-b');
  stage(ctx.db, reqA, tms(50));
  stage(ctx.db, reqB, tms(60));
  const movedA = reroute(ctx.db, { from: 'analysis', to: 'backup', requests: [reqA] }, tms(200));
  assert.equal(movedA.accepted.length, 1);
  assert.equal(movedA.accepted[0].expiresAt, tms(60200));

  const cancelled = cancel(ctx.db, 'batch-a', tms(300));
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(auditDesk(ctx.db).ok, true);

  const movedB = reroute(ctx.db, { from: 'analysis', to: 'backup', requests: [reqB] }, tms(400));
  assert.equal(movedB.accepted[0].expiresAt, tms(60400));
  const swept = sweep(ctx.db, tms(60401));
  assert.deepEqual(swept.expired, ['batch-b']);
  assert.equal(requestStatus(ctx.db, 'batch-b', tms(60402)).state, 'expired');
  assert.equal(auditDesk(ctx.db).ok, true);

  const report = routeComparison(ctx.db, { from: 'analysis', to: 'backup' }, tms(60402));
  const bItem = report.routes.find(route => route.id === 'backup').items.find(item => item.id === 'batch-b');
  assert.equal(bItem.category, 'rerouted_expired');
  const aItem = report.routes.find(route => route.id === 'backup').items.find(item => item.id === 'batch-a');
  assert.equal(aItem.category, 'rerouted_cancelled');
});

test('两条线路共用见证身份时，旧绑定见证以 wrong_binding 被拒，备线新见证正常签出', t => {
  const ctx = twoRouteSetup(t, { sharedWitness: true });
  ctx.line = ctx.common;
  const reqA = request('batch-a');
  const ra = stage(ctx.db, reqA, tms(50));
  const moved = reroute(ctx.db, { from: 'analysis', to: 'backup', requests: [reqA] }, tms(200));
  const decision = moved.accepted[0];

  // 同一见证者签名，但材料仍绑定旧线路/旧策略摘要 → 绑定校验失败
  const oldProof = signedProof(ctx, ra, tms(220), { channel: digest('old-shared') });
  assert.throws(() => dispatch(ctx.db, 'batch-a', oldProof, ctx.keys.desk.privateKey, tms(230)),
    code('wrong_binding'));
  assert.equal(requestStatus(ctx.db, 'batch-a', tms(231)).state, 'reserved');

  // 按备线绑定重新观察并由同一见证身份签名 → 成功
  const newProof = channelProof(ctx, {
    id: 'batch-a', line: ctx.backup, version: decision.version, payloadHash: decision.payloadHash,
    at: tms(240), channel: digest('new-shared'), key: ctx.keys.witness
  });
  const packet = dispatch(ctx.db, 'batch-a', newProof, ctx.keys.desk.privateKey, tms(250));
  assert.equal(packet.permit.body.route, 'backup');
  assert.equal(packet.permit.body.payloadHash, decision.payloadHash);
  assert.equal(auditDesk(ctx.db).ok, true);
});
