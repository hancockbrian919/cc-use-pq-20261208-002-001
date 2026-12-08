import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../lib/format.js';

// 线路改派全流程 CLI 演练：
// 常用线路 analysis 上有两笔预留（A/B）和一笔已签出无结果的 C；
// 获准备用线路 backup 字段更少、额度有限且另有新申请；
// 改派保留原排队顺位，逐笔报告承接结果，新见证绑定备线，旧线晚到结果仍按原线归账。

const root = mkdtempSync(join(tmpdir(), 'egress-reroute-demo-'));
const file = fileURLToPath(new URL('../bin/egress.js', import.meta.url));
const source = JSON.parse(readFileSync(new URL('../examples/sample.json', import.meta.url), 'utf8'));
const baseline = source.measurements[0].at;

function jsonFile(name, content) {
  const path = join(root, name + '.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

function run(command, ...args) {
  const result = spawnSync(process.execPath, [file, command, ...args], { encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} 失败: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function runExpectFailure(command, ...args) {
  const result = spawnSync(process.execPath, [file, command, ...args], { encoding: 'utf8' });
  assert.notEqual(result.status, 0, `${command} 应当被拒绝`);
  const line = result.stderr.split('\n').find(item => item.startsWith('{'));
  return JSON.parse(line);
}

function key(name) {
  const paths = run('keygen', '--path', join(root, name));
  return { publicKey: JSON.parse(readFileSync(paths.publicPath)).publicKey, path: paths.privatePath };
}

try {
  const deskKey = key('desk');
  const commonWitness = key('witness-common');
  const backupWitness = key('witness-backup');
  const deskDb = join(root, 'desk.sqlite');
  const commonRelay = join(root, 'relay-common.sqlite');
  const backupRelay = join(root, 'relay-backup.sqlite');
  const deskArgs = ['--db', deskDb];
  const now = offset => ['--now', String(baseline + offset)];

  const commonRoute = {
    id: 'analysis', zone: 'line-a', purpose: 'forecast', endpoint: 'predictor.example.invalid',
    port: 443, pin: digest('common-host'), witness: commonWitness.publicKey,
    fields: [{ name: 'heat', use: 'rounded', places: 1 }, { name: 'pressure', use: 'copy', places: 0 }],
    startMinute: 0, endMinute: 1440, dailyBytes: 50000, permitMinutes: 2, maxSampleAgeMinutes: 30
  };
  const backupRoute = {
    id: 'backup', zone: 'line-a', purpose: 'forecast', endpoint: 'backup-predictor.example.invalid',
    port: 443, pin: digest('backup-host'), witness: backupWitness.publicKey,
    fields: [{ name: 'heat', use: 'rounded', places: 0 }],
    startMinute: 0, endMinute: 1440, dailyBytes: 800, permitMinutes: 10, maxSampleAgeMinutes: 120
  };

  run('init', ...deskArgs, ...now(0), '--input', jsonFile('desk-profile', { issuerKey: deskKey.publicKey }));
  run('relay-init', '--db', commonRelay, '--input',
    jsonFile('relay-common-profile', { issuerKey: deskKey.publicKey, witnessKey: commonWitness.publicKey }));
  run('relay-init', '--db', backupRelay, '--input',
    jsonFile('relay-backup-profile', { issuerKey: deskKey.publicKey, witnessKey: backupWitness.publicKey }));
  run('activate', ...deskArgs, ...now(0), '--input',
    jsonFile('policy-two-lines', { version: 1, routes: [commonRoute, backupRoute] }));
  const trust = run('policy-identity', ...deskArgs, '--version', '1');

  // 常用线路上的两笔在途预测批，以及一笔已签出的外发 C
  const batchA = source;
  const batchB = { ...source, id: 'trend-batch-b' };
  const batchC = { ...source, id: 'trend-batch-c' };
  const reservedA = run('reserve', ...deskArgs, ...now(10), '--input', jsonFile('batch-a', batchA));
  const reservedB = run('reserve', ...deskArgs, ...now(20), '--input', jsonFile('batch-b', batchB));
  const reservedC = run('reserve', ...deskArgs, ...now(22), '--input', jsonFile('batch-c', batchC));
  assert.deepEqual(reservedA.removed, ['internal']);

  const channelC = digest('channel-c');
  const observedC = {
    id: batchC.id, route: commonRoute.id, version: 1, payloadHash: reservedC.payloadHash,
    endpoint: commonRoute.endpoint, port: commonRoute.port, pin: commonRoute.pin, tls: '1.3', verified: true,
    observedAt: baseline + 24, channel: channelC
  };
  const proofC = run('relay-attest', '--db', commonRelay, ...now(25), '--input', jsonFile('observed-c', observedC),
    '--key', commonWitness.path);
  const packetC = run('depart', ...deskArgs, ...now(26), '--id', batchC.id, '--key', deskKey.path,
    '--input', jsonFile('channel-c-proof', proofC));
  assert.equal(packetC.permit.body.route, 'analysis');
  run('relay-claim', '--db', commonRelay, ...now(30),
    '--input', jsonFile('packet-c', { permit: packetC.permit, payload: packetC.payload }), '--channel', channelC);

  // 备用线路同时服务的新到普通申请，先占用一部分备线额度
  const newBackup = { ...source, id: 'trend-new-backup', route: 'backup' };
  const reservedNew = run('reserve', ...deskArgs, ...now(40), '--input', jsonFile('batch-new-backup', newBackup));
  assert.equal(reservedNew.route, 'backup');

  // 办理线路改派：携带原始请求文档，指纹须与原预留一致；系统按原排队顺位分配备线额度
  const plan = { from: 'analysis', to: 'backup', requests: [batchA, batchB] };
  const rerouted = run('reroute', ...deskArgs, ...now(50), '--input', jsonFile('reroute-plan', plan));
  assert.equal(rerouted.replayed, false);
  assert.deepEqual(rerouted.accepted.map(item => item.id), ['trend-batch-a', 'trend-batch-b']);
  assert.deepEqual(rerouted.accepted.map(item => item.queuePosition), [1, 2]);
  assert.equal(rerouted.declined.length, 0);
  assert.ok(rerouted.quota.target.used >= rerouted.accepted.reduce((s, i) => s + i.bytes, 0));

  const compareBefore = run('route-compare', ...deskArgs, ...now(51),
    '--input', jsonFile('compare-before', { from: 'analysis', to: 'backup' }));
  assert.deepEqual(compareBefore.buckets.sourcePending.map(item => item.id), ['trend-batch-c']);
  assert.deepEqual(compareBefore.buckets.continued.map(item => item.id).sort(), ['trend-batch-a', 'trend-batch-b']);

  // 旧线路的见证与旧载荷证据不能领取改派后的新资料（此时 A 仍为备线预留）
  const staleObservedA = {
    id: batchA.id, route: commonRoute.id, version: reservedA.version, payloadHash: reservedA.payloadHash,
    endpoint: commonRoute.endpoint, port: commonRoute.port, pin: commonRoute.pin, tls: '1.3', verified: true,
    observedAt: baseline + 54, channel: digest('stale-channel-a')
  };
  const staleProofA = run('relay-attest', '--db', commonRelay, ...now(55),
    '--input', jsonFile('observed-stale-a', staleObservedA), '--key', commonWitness.path);
  const rejected = runExpectFailure('depart', ...deskArgs, ...now(56), '--id', batchA.id, '--key', deskKey.path,
    '--input', jsonFile('stale-channel-proof-a', staleProofA));
  assert.ok(['bad_signature', 'wrong_binding'].includes(rejected.code), `旧证据应被拒绝，实际 ${rejected.code}`);
  const statusA0 = run('status', ...deskArgs, ...now(57), '--id', batchA.id);
  assert.equal(statusA0.state, 'reserved');
  assert.equal(statusA0.route, 'backup');

  // 继续 A 的后续外发：见证观察必须使用备线对端、摘要和备线见证身份
  async function continueOnBackup(batch, decision, offset) {
    const channel = digest('backup-channel-' + batch.id);
    const observed = {
      id: batch.id, route: backupRoute.id, version: decision.version, payloadHash: decision.payloadHash,
      endpoint: backupRoute.endpoint, port: backupRoute.port, pin: backupRoute.pin, tls: '1.3', verified: true,
      observedAt: baseline + offset, channel
    };
    const proof = run('relay-attest', '--db', backupRelay, ...now(offset + 1),
      '--input', jsonFile('observed-' + batch.id, observed), '--key', backupWitness.path);
    const packet = run('depart', ...deskArgs, ...now(offset + 2), '--id', batch.id, '--key', deskKey.path,
      '--input', jsonFile('channel-proof-' + batch.id, proof));
    assert.equal(packet.permit.body.route, 'backup');
    assert.equal(packet.permit.body.payloadHash, decision.payloadHash);
    assert.equal(packet.payload.samples[0].metrics.heat, 10);
    assert.equal(Object.hasOwn(packet.payload.samples[0].metrics, 'pressure'), false);
    assert.equal(Object.hasOwn(packet.payload.samples[0].metrics, 'internal'), false);
    run('relay-claim', '--db', backupRelay, ...now(offset + 3),
      '--input', jsonFile('packet-' + batch.id, { permit: packet.permit, payload: packet.payload }), '--channel', channel);
    const receipt = run('relay-record', '--db', backupRelay, ...now(offset + 10), '--id', batch.id,
      '--input', jsonFile('result-' + batch.id, { result: 'delivered', observedAt: baseline + offset + 8 }),
      '--key', backupWitness.path);
    const collected = run('collect', ...deskArgs, ...now(offset + 11),
      '--input', jsonFile('collect-' + batch.id, { observations: [receipt] }));
    assert.equal(collected.applied[0].state, 'delivered');
    return packet;
  }

  const decisionA = rerouted.accepted.find(item => item.id === batchA.id);
  await continueOnBackup(batchA, decisionA, 60);

  const decisionB = rerouted.accepted.find(item => item.id === batchB.id);
  await continueOnBackup(batchB, decisionB, 80);

  // 原线已签出的 C：结果在改派之后才送到，仍按原线路/原策略归账
  const receiptC = run('relay-record', '--db', commonRelay, ...now(201), '--id', batchC.id,
    '--input', jsonFile('result-c', { result: 'delivered', observedAt: baseline + 190 }),
    '--key', commonWitness.path);
  const collectedC = run('collect', ...deskArgs, ...now(202),
    '--input', jsonFile('collect-c', { observations: [receiptC] }));
  assert.equal(collectedC.applied[0].state, 'delivered');
  const statusC = run('status', ...deskArgs, ...now(203), '--id', batchC.id);
  assert.equal(statusC.state, 'delivered');
  assert.equal(statusC.route, 'analysis');

  const finalReport = run('route-compare', ...deskArgs, ...now(210),
    '--input', jsonFile('compare-after', { from: 'analysis', to: 'backup' }));
  assert.deepEqual(finalReport.buckets.sourcePending, []);
  assert.deepEqual(finalReport.buckets.sourceSettled.map(item => item.id), ['trend-batch-c']);
  assert.deepEqual(finalReport.buckets.continued.map(item => [item.id, item.category]).sort(), [
    ['trend-batch-a', 'continued_settled'],
    ['trend-batch-b', 'continued_settled']
  ]);
  const byRoute = Object.fromEntries(finalReport.routes.map(route => [route.id, route]));
  assert.equal(byRoute.analysis.used, reservedC.bytes);
  assert.ok(byRoute.backup.used >= reservedNew.bytes + decisionA.bytes + decisionB.bytes);

  const evidenceA = run('evidence', ...deskArgs, '--id', batchA.id);
  const verified = run('verify', '--input', jsonFile('evidence-a', evidenceA),
    '--trust', jsonFile('trust', trust));
  assert.equal(verified.observation, 'delivered');
  const audit = run('audit', ...deskArgs);
  assert.equal(audit.ok, true, JSON.stringify(audit.issues));

  process.stdout.write(JSON.stringify({
    rerouted: rerouted.accepted.map(item => ({ id: item.id, position: item.queuePosition, route: item.route, bytes: item.bytes })),
    rejectedOldEvidence: rejected.code,
    sourceLateSettlement: collectedC.applied[0].state,
    occupancy: {
      analysis: { used: byRoute.analysis.used, capacity: byRoute.analysis.capacity },
      backup: { used: byRoute.backup.used, capacity: byRoute.backup.capacity, available: byRoute.backup.available }
    },
    buckets: {
      continued: finalReport.buckets.continued.map(item => item.id),
      notAccepted: finalReport.buckets.notAccepted.map(item => item.id),
      sourceSettled: finalReport.buckets.sourceSettled.map(item => item.id)
    },
    audit: audit.ok
  }) + '\n');
} finally {
  rmSync(root, { recursive: true, force: true });
}
