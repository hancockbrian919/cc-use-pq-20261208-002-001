import { atomic, desk } from '../database.js';
import { check, ident, instant, integer } from '../format.js';

const division = {
  departed: 'collect',
  uncertain: 'investigate',
  reserved: 'stage'
};

export function operationsQueue(db, now, { route = null, limit = 50 } = {}) {
  instant(now, '查看时间');
  integer(limit, '每页数量', 1, 250);
  if (route !== null) ident(route, '线路');
  return atomic(db, () => {
    check(now >= desk(db).written_at, 'bad_query_time', '待办以当前业务时间为准');
    const rows = db.prepare(`
      SELECT id,route,version,expires,charged,state
      FROM requests WHERE state IN ('reserved','departed','uncertain')
        AND (? IS NULL OR route=?)
      ORDER BY CASE
        WHEN state='departed' AND expires<=? THEN 0
        WHEN state='uncertain' THEN 1
        WHEN state='departed' THEN 2
        WHEN expires<=? THEN 3
        ELSE 4 END,
        expires,id LIMIT ?
    `).all(route, route, now, now, limit + 1);
    const page = rows.slice(0, limit);
    const lineage = new Map();
    if (page.length) {
      const placeholders = page.map(() => '?').join(',');
      const events = db.prepare(`
        SELECT request_id AS id, detail FROM events WHERE kind='rerouted'
          AND request_id IN (${placeholders}) ORDER BY ordinal
      `).all(...page.map(row => row.id));
      for (const event of events) lineage.set(event.id, JSON.parse(event.detail));
    }
    return {
      at: now,
      truncated: rows.length > limit,
      tasks: page.map(row => {
        const action = row.expires > now || row.state === 'uncertain' ? division[row.state]
          : row.state === 'departed' ? 'flag-uncertain' : 'sweep';
        const rerouted = lineage.get(row.id);
        return {
          id: row.id, route: row.route, version: row.version, action, expiresAt: row.expires,
          heldBytes: row.state === 'reserved' && row.expires <= now ? 0 : row.charged,
          ...(rerouted ? { reroutedFrom: rerouted.from, queuePosition: rerouted.queuePosition } : {})
        };
      })
    };
  }, true);
}
