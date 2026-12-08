import { atomic, desk, moveClock, policyRow } from '../database.js';
import { RuleError, check, digest, ident, instant } from '../format.js';
import { normalizeRequest } from '../intake/batch.js';
import { projectForRoute } from '../intake/profile.js';
import { dayMs, routeFor } from '../policy/contract.js';
import { append } from '../journal/events.js';
import { releaseExpired, usedByRoute } from './quota.js';

const MAX_ITEMS = 200;

function pick(value, keys) {
  for (const key of keys) {
    if (value[key] !== undefined && value[key] !== null) return value[key];
  }
  return undefined;
}

function readIdList(value, label) {
  check(Array.isArray(value) && value.length > 0 && value.length <= MAX_ITEMS,
    'bad_input', `${label} 需要 1 至 ${MAX_ITEMS} 项`);
  return value.map(id => ident(id, label));
}

// 改派计划可以携带原始请求文档（与 reserve 同一契约，指纹须与原预留一致），
// 也可以只给编号；只给编号时只能从台账已净化载荷再投影，必需指标按计划声明。
export function readReroutePlan(value) {
  check(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype,
    'bad_input', '改派计划必须为 JSON 对象');
  const from = ident(pick(value, ['from', 'source', 'fromRoute', 'sourceRoute', 'oldRoute', 'oldRouteId', 'commonRoute', 'route']), '原线路');
  const to = ident(pick(value, ['to', 'target', 'toRoute', 'targetRoute', 'newRoute', 'newRouteId', 'backupRoute', 'destination', 'dest']), '备用线路');
  check(from !== to, 'bad_input', '改派的原线路与备用线路不能是同一条');

  const items = [];
  const pushItem = item => {
    const id = ident(item.id, '请求编号');
    const existing = items.find(entry => entry.id === id);
    if (!existing) {
      items.push(item);
    } else if (item.request && !existing.request) {
      existing.request = item.request;
    }
  };

  const requests = pick(value, ['requests', 'batches', 'docs', 'payloads']);
  if (requests !== undefined) {
    check(Array.isArray(requests) && requests.length > 0 && requests.length <= MAX_ITEMS,
      'bad_input', 'requests 需要 1 至 ' + MAX_ITEMS + ' 份原始请求');
    for (const doc of requests) {
      const request = normalizeRequest(doc);
      pushItem({ id: request.id, request });
    }
  }

  const entries = pick(value, ['items', 'entries']);
  if (entries !== undefined) {
    check(Array.isArray(entries) && entries.length > 0 && entries.length <= MAX_ITEMS,
      'bad_input', 'items 需要 1 至 ' + MAX_ITEMS + ' 个改派项');
    for (const entry of entries) {
      if (typeof entry === 'string') {
        pushItem({ id: ident(entry, '请求编号') });
      } else if (entry && typeof entry === 'object' && Object.getPrototypeOf(entry) === Object.prototype) {
        if (entry.request) {
          const request = normalizeRequest(entry.request);
          pushItem({ id: ident(entry.id ?? request.id, '请求编号'), request });
        } else {
          pushItem({
            id: ident(entry.id, '请求编号'),
            required: Array.isArray(entry.required) ? entry.required.map(key => ident(key, '必需指标')) : undefined
          });
        }
      } else {
        throw new RuleError('bad_input', '改派项格式不符');
      }
    }
  }

  const ids = pick(value, ['ids', 'idList', 'requestIds']);
  if (ids !== undefined) {
    for (const id of readIdList(ids, '请求编号')) pushItem({ id });
  }

  const requiredOverride = value.required && typeof value.required === 'object'
    && Object.getPrototypeOf(value.required) === Object.prototype ? value.required : null;

  const plan = { from, to, items, requiredOverride };
  plan.planHash = digest({
    from, to,
    items: items.map(item => item.request
      ? { id: item.id, fingerprint: digest(item.request) }
      : { id: item.id, required: item.required ?? null })
  });
  return plan;
}

function reservedOrdinals(db, ids) {
  const map = new Map();
  if (!ids.length) return map;
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT request_id AS id, MIN(ordinal) AS ordinal
    FROM events WHERE kind='reserved' AND request_id IN (${placeholders})
    GROUP BY request_id
  `).all(...ids);
  for (const row of rows) map.set(row.id, row.ordinal);
  return map;
}

function decline(id, code, message, extra = {}) {
  return { id, accepted: false, code, message, ...extra };
}

function itemFromStoredRow(row, item, requiredOverride) {
  const stored = JSON.parse(row.payload);
  const requiredRaw = item.required ?? requiredOverride?.[row.id] ?? [];
  const required = (Array.isArray(requiredRaw) ? requiredRaw : [])
    .map(key => ident(key, '必需指标')).sort();
  const measurements = [...stored.samples].sort((a, b) => a.at - b.at || (a.sensor < b.sensor ? -1 : a.sensor > b.sensor ? 1 : 0));
  // 台账载荷已是原线路获准的最小投影；这里不再走要求 required 非空的完整请求校验。
  return { id: row.id, route: row.route, zone: stored.zone, purpose: stored.purpose, required, measurements };
}

// 对单个旧预留按备用线路规则投影；任何业务不符都以 RuleError 抛出，由批次收为逐项结论。
function projectCandidate(db, candidate, target, now, requiredOverride) {
  const { row, item } = candidate;
  if (row.state !== 'reserved') {
    throw new RuleError('wrong_state', `请求 ${row.id} 当前状态为 ${row.state}，只有未发出的预留可以改派`);
  }
  if (row.expires <= now) {
    throw new RuleError('reservation_expired', `请求 ${row.id} 的旧预留已过截止，不能改派`);
  }
  let request = item.request;
  if (request) {
    check(row.fingerprint === digest(request), 'request_conflict',
      `改派材料与 ${row.id} 原预留内容指纹不一致，不能替换已承诺的批次内容`);
  } else {
    request = itemFromStoredRow(row, item, requiredOverride);
  }
  return projectForRoute(request, target, now);
}

function rankCandidates(db, plan) {
  let candidates;
  if (plan.items.length === 0) {
    candidates = db.prepare("SELECT * FROM requests WHERE route=? AND state='reserved' ORDER BY created,id")
      .all(plan.from)
      .map(row => ({ id: row.id, row, item: { id: row.id } }));
  } else {
    candidates = plan.items.map(item => {
      const row = db.prepare('SELECT * FROM requests WHERE id=?').get(item.id);
      return row ? { id: item.id, row, item } : { id: item.id, missing: true, item };
    });
  }
  const ordinals = reservedOrdinals(db, candidates.filter(c => !c.missing).map(c => c.id));
  const keyOf = candidate => candidate.missing
    ? [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, candidate.id]
    : [candidate.row.created, ordinals.get(candidate.row.id) ?? candidate.row.rowid, candidate.row.id];
  return candidates.sort((a, b) => {
    const ka = keyOf(a);
    const kb = keyOf(b);
    for (let i = 0; i < ka.length; i += 1) {
      if (ka[i] < kb[i]) return -1;
      if (ka[i] > kb[i]) return 1;
    }
    return 0;
  });
}

function quotaView(db, route, day, now) {
  const used = usedByRoute(db, route.id, day, now);
  return { id: route.id, capacity: route.dailyBytes, used, available: Math.max(0, route.dailyBytes - used) };
}

// 纯规划：不写库、不推进时钟，返回与正式改派一致的逐项结论和额度模拟。
export function evaluateReroute(db, plan, now, { persist } = {}) {
  const policy = policyRow(db);
  const source = routeFor(policy.body, plan.from);
  const target = routeFor(policy.body, plan.to);
  const day = Math.floor(now / dayMs);
  const candidates = rankCandidates(db, plan);

  const sourceBefore = quotaView(db, source, day, now);
  const targetBefore = quotaView(db, target, day, now);
  let remaining = targetBefore.available;

  const accepted = [];
  const declined = [];
  let queuePosition = 0;
  let movedBytes = 0;
  let releasedSourceBytes = 0;

  for (const candidate of candidates) {
    const id = candidate.id;
    if (candidate.missing) {
      declined.push(decline(id, 'unknown_request', '没有此外发请求'));
      continue;
    }
    const { row } = candidate;
    if (row.route !== plan.from) {
      declined.push(decline(id, 'wrong_route',
        `请求当前属于线路 ${row.route}，不是原线路 ${plan.from} 的预留`, { state: row.state }));
      continue;
    }
    queuePosition += 1;
    const rank = queuePosition;
    const priorityAt = row.created;
    try {
      const projection = projectCandidate(db, candidate, target, now, plan.requiredOverride);
      if (projection.bytes > remaining) {
        declined.push(decline(id, 'quota_exceeded',
          `备用线路承接 ${id} 需要 ${projection.bytes} 字节，当前仅剩 ${remaining} 字节`,
          { queuePosition: rank, priorityAt, neededBytes: projection.bytes, availableBytes: Math.max(0, remaining) }));
        continue;
      }
      const decision = {
        id, accepted: true, route: target.id, version: policy.version, state: 'reserved',
        queuePosition: rank, priorityAt, day: projection.day, bytes: projection.bytes, charged: projection.bytes,
        payloadHash: projection.payloadHash, expiresAt: projection.expiresAt, removed: projection.removed
      };
      if (persist) {
        db.prepare(`
          UPDATE requests SET route=?, version=?, budget_day=?, bytes=?, payload_hash=?, payload=?, expires=?, charged=?
          WHERE id=?
        `).run(target.id, policy.version, projection.day, projection.bytes, projection.payloadHash,
          projection.encoded, projection.expiresAt, projection.bytes, id);
        append(db, now, 'rerouted', {
          from: plan.from, to: target.id, version: policy.version, route: target.id,
          day: projection.day, expiry: projection.expiresAt, bytes: projection.bytes,
          payloadHash: projection.payloadHash, fingerprint: row.fingerprint, removed: projection.removed,
          queuePosition: rank, priorityAt,
          previous: {
            route: row.route, version: row.version, day: row.budget_day,
            bytes: row.bytes, payloadHash: row.payload_hash, expires: row.expires
          }
        }, id);
      }
      remaining -= projection.bytes;
      movedBytes += projection.bytes;
      releasedSourceBytes += row.charged;
      accepted.push(decision);
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      declined.push(decline(id, error.code, error.message, { queuePosition: rank, priorityAt }));
    }
  }

  const sourceAfter = persist ? quotaView(db, source, day, now)
    : { ...sourceBefore, used: Math.max(0, sourceBefore.used - releasedSourceBytes),
      available: Math.max(0, sourceBefore.capacity - Math.max(0, sourceBefore.used - releasedSourceBytes)) };
  const targetAfter = persist ? quotaView(db, target, day, now)
    : { ...targetBefore, used: targetBefore.used + movedBytes,
      available: Math.max(0, targetBefore.capacity - targetBefore.used - movedBytes) };

  return {
    at: now,
    from: plan.from,
    to: plan.to,
    policyVersion: policy.version,
    planHash: plan.planHash,
    candidates: candidates.length,
    accepted,
    declined,
    summary: {
      accepted: accepted.length,
      declined: declined.length,
      movedBytes,
      releasedSourceBytes,
      targetHeadroomBefore: targetBefore.available,
      targetHeadroomAfter: targetAfter.available
    },
    quota: { source: sourceAfter, target: targetAfter }
  };
}

function findReplayBatch(db, planHash) {
  const rows = db.prepare(`
    SELECT detail FROM events WHERE kind='reroute' AND request_id IS NULL ORDER BY ordinal DESC
  `).all();
  for (const row of rows) {
    const detail = JSON.parse(row.detail);
    if (detail.planHash === planHash) return detail;
  }
  return null;
}

export function reroute(db, input, now) {
  const plan = readReroutePlan(input);
  instant(now, '当前时间');
  return atomic(db, () => {
    const replay = findReplayBatch(db, plan.planHash);
    if (replay) {
      return { ...replay.result, replayed: true };
    }
    moveClock(db, now);
    releaseExpired(db, now, append);
    const result = evaluateReroute(db, plan, now, { persist: true });
    append(db, now, 'reroute', {
      planHash: plan.planHash, at: now, from: plan.from, to: plan.to,
      version: result.policyVersion, result
    }, null);
    return { ...result, replayed: false };
  });
}

export const rerouteRequests = reroute;
export const reassign = reroute;

export function previewReroute(db, input, now) {
  const plan = readReroutePlan(input);
  instant(now, '当前时间');
  return atomic(db, () => {
    check(desk(db).written_at <= now, 'clock_backwards', '改派预检时间早于最后业务写入');
    return { ...evaluateReroute(db, plan, now, { persist: false }), dryRun: true };
  }, true);
}

function itemView(row, category, lineage, decline) {
  return {
    id: row.id,
    route: row.route,
    state: row.state,
    category,
    version: row.version,
    bytes: row.bytes,
    charged: row.charged,
    createdAt: row.created,
    expiresAt: row.expires,
    observedAt: row.result ? JSON.parse(row.result).body.observedAt : null,
    reroutedFrom: lineage?.from ?? null,
    reroutedAt: lineage?.at ?? null,
    queuePosition: lineage?.queuePosition ?? null,
    ...(decline ? { decline: { code: decline.code, message: decline.message, at: decline.at } } : {})
  };
}

// 对照原线路与备用线路的实际占用，并把改派相关业务分为：
// continued（延续到备线）、notAccepted（未承接及原因）、sourcePending（原线签出待查证）。
export function routeComparison(db, input = {}, now = Date.now()) {
  instant(now, '查看时间');
  const options = input && typeof input === 'object' ? input : {};
  return atomic(db, () => {
    check(now >= desk(db).written_at, 'bad_query_time', '对照查询时间不能早于台账最后写入');
    const policy = policyRow(db);
    const day = Math.floor(now / dayMs);
    const configs = new Map(policy.body.routes.map(route => [route.id, route]));

    const optionFrom = options.from ?? options.source ?? options.fromRoute ?? options.sourceRoute ?? options.oldRoute ?? options.route;
    const optionTo = options.to ?? options.target ?? options.toRoute ?? options.targetRoute ?? options.newRoute ?? options.backupRoute ?? options.destination;
    let wanted;
    if (Array.isArray(options.routes) && options.routes.length > 0) {
      wanted = [...new Set(options.routes.map(id => ident(id, '线路')))];
    } else {
      const pair = [optionFrom, optionTo].filter(value => value !== undefined && value !== null && value !== '')
        .map(id => ident(id, '线路'));
      wanted = pair.length ? [...new Set(pair)] : policy.body.routes.map(route => route.id);
    }

    const placeholders = wanted.map(() => '?').join(',');
    const rows = wanted.length
      ? db.prepare(`SELECT * FROM requests WHERE budget_day=? AND route IN (${placeholders}) ORDER BY id`).all(day, ...wanted)
      : [];

    const lineage = new Map();
    for (const event of db.prepare("SELECT request_id,time,detail FROM events WHERE kind='rerouted' ORDER BY ordinal").all()) {
      lineage.set(event.request_id, { ...JSON.parse(event.detail), at: event.time });
    }

    const batches = db.prepare(`
      SELECT ordinal,time,detail FROM events WHERE kind='reroute' AND request_id IS NULL ORDER BY ordinal
    `).all().map(event => ({ ordinal: event.ordinal, at: event.time, ...JSON.parse(event.detail) }));
    const latestBatch = batches.at(-1) ?? null;
    const declineReason = new Map();
    for (const batch of batches) {
      for (const item of batch.result?.declined ?? batch.declined ?? []) {
        declineReason.set(item.id, { ...item, at: batch.at, batchOrdinal: batch.ordinal });
      }
    }

    const itemsByRoute = new Map(wanted.map(id => [id, []]));
    const buckets = { continued: [], notAccepted: [], sourcePending: [], sourceSettled: [], ordinary: [] };

    for (const row of rows) {
      const lin = lineage.get(row.id) ?? null;
      const decline = declineReason.get(row.id) ?? null;
      let category;
      let bucket = null;

      if (lin && row.route === lin.to) {
        if (row.state === 'reserved') category = 'rerouted_waiting';
        else if (row.state === 'departed' || row.state === 'uncertain') category = 'continued_in_flight';
        else if (row.state === 'delivered' || row.state === 'absent') category = 'continued_settled';
        else category = 'rerouted_' + row.state;
        if (category.startsWith('continued_') || category === 'rerouted_waiting') {
          bucket = buckets.continued;
        }
      } else if (row.state === 'departed' || row.state === 'uncertain') {
        category = 'source_pending';
        bucket = buckets.sourcePending;
      } else if (row.state === 'delivered' || row.state === 'absent') {
        category = 'source_settled';
        bucket = buckets.sourceSettled;
      } else if (row.state === 'reserved' && decline) {
        category = 'not_accepted';
        bucket = buckets.notAccepted;
      } else if (row.state === 'reserved') {
        category = lin ? 'reroute_lineage_reserved' : 'reserved';
        bucket = buckets.ordinary;
      } else {
        category = row.state;
      }

      const view = itemView(row, category, lin, decline);
      itemsByRoute.get(row.route)?.push(view);
      bucket?.push(view);
    }

    const routes = wanted.map(id => {
      const route = configs.get(id);
      const used = usedByRoute(db, id, day, now);
      const items = itemsByRoute.get(id) ?? [];
      const counts = {};
      for (const item of items) counts[item.state] = (counts[item.state] ?? 0) + 1;
      const role = optionFrom === id ? 'source' : optionTo === id ? 'target' : null;
      return {
        id,
        role,
        known: Boolean(route),
        capacity: route?.dailyBytes ?? null,
        used,
        available: route ? Math.max(0, route.dailyBytes - used) : null,
        window: route ? { startMinute: route.startMinute, endMinute: route.endMinute, permitMinutes: route.permitMinutes } : null,
        counts,
        items
      };
    });

    return {
      at: now,
      day,
      policyVersion: policy.version,
      routes,
      reroute: {
        batchCount: batches.length,
        latest: latestBatch ? {
          at: latestBatch.at,
          from: latestBatch.from,
          to: latestBatch.to,
          planHash: latestBatch.planHash,
          accepted: latestBatch.result?.accepted ?? [],
          declined: latestBatch.result?.declined ?? []
        } : null
      },
      buckets
    };
  }, true);
}

export const routeOccupancy = routeComparison;
export const compareRoutes = routeComparison;
