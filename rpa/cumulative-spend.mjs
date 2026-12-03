import crypto from 'node:crypto';

export const CUMULATIVE_SOURCE = '累计快照差值';
export const SNAPSHOT_SOURCE = '千川官方页面累计快照';
export const CUMULATIVE_GRAIN = '实际采样窗口';
export const CUMULATIVE_VERSION = 'live';
export const CUMULATIVE_ZONE = 'Asia/Shanghai';
export const MAX_WINDOW_DRIFT_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const ACCOUNT_ID = /^\d{1,64}$/;
const SCOPE = /^[a-z][a-z0-9_-]{1,79}$/;
const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone: CUMULATIVE_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit' });

const hashKey = (namespace, value) => `${namespace}:${crypto.createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
const dayAt = time => localDate.format(time);
export function exactInstant(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function readCumulativeSpendFacts(db, account, since = '', room = null) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cumulative_spend_facts'").get()) return [];
  return db.prepare(`SELECT json FROM cumulative_spend_facts WHERE account=? AND window_end>?
    AND (? IS NULL OR room=?) ORDER BY window_end,room,window_start`).all(account, since, room, room)
    .map(row => JSON.parse(row.json));
}

export function windowKindFor(start, end) {
  return Date.parse(start) % HOUR_MS === 0 && Date.parse(end) - Date.parse(start) === HOUR_MS
    ? '自然小时边界' : '非整点采样窗口';
}

export const CUMULATIVE_ERRORS = Object.freeze({
  account_unconfigured: '已保存的千川户配置无法读取或没有明确的连接映射',
  account_mismatch: '千川页面未核验为已保存的目标户，已停止采集',
  forbidden: '已保存的千川户不可见或无权查看该场次',
  needs_login: '千川登录会话已失效或尚未打开',
  challenge: '千川需要扫码、验证码或平台验证，已停止采集',
  room_mismatch: '千川页面未核验为目标场次，已停止采集',
  scope_unknown: '千川页面未提供可核验的同场累计消耗口径',
  read_failed: '千川累计快照读取失败',
});

export function cumulativeError(error, fallback = 'read_failed') {
  const code = Object.hasOwn(CUMULATIVE_ERRORS, error?.kind) ? error.kind : fallback;
  return { code, message: CUMULATIVE_ERRORS[code] };
}

export function spendObservation(account, room, accountId, sample) {
  if (!account?.uid || !room?.id || !exactInstant(sample?.sampledAt))
    throw new Error('累计快照缺少已保存的账号、场次或采样时间');
  const common = { account: account.id, room: room.id, sessionKey: hashKey('session', `${account.uid}:${room.id}`),
    advertiserKey: ACCOUNT_ID.test(accountId || '') ? hashKey('advertiser', accountId) : null,
    metricKey: 'stat_cost', source: SNAPSHOT_SOURCE, sampledAt: sample.sampledAt, timeZone: CUMULATIVE_ZONE };
  if (sample.ok === false) return { ...common, error: cumulativeError({ kind: sample.error }).code };
  if (sample.accountVerified !== true || !common.advertiserKey || sample.roomId !== room.id)
    throw Object.assign(new Error(CUMULATIVE_ERRORS.account_mismatch), { kind: 'account_mismatch' });
  const amount = typeof sample.amount === 'string' && /^(\d{1,14})(?:\.(\d{1,2}))?$/.exec(sample.amount);
  const cents = amount ? Number(amount[1]) * 100 + Number((amount[2] || '').padEnd(2, '0')) : NaN;
  if (sample.unit !== '元' || !Number.isSafeInteger(cents) || !SCOPE.test(sample.scope || '') ||
      !['live', 'ended', 'unknown'].includes(sample.streamState))
    throw Object.assign(new Error(CUMULATIVE_ERRORS.scope_unknown), { kind: 'scope_unknown' });
  const streamState = room.state === sample.streamState ? sample.streamState : 'unknown';
  const display = sample.display ?? sample.amount;
  const visibleAmount = typeof display === 'string' && display.trim().match(
    /^(?:[¥￥]\s*)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)\s*元?$/);
  if (!visibleAmount || Number(visibleAmount[1].replaceAll(',', '')) !== Number(sample.amount))
    throw Object.assign(new Error(CUMULATIVE_ERRORS.scope_unknown), { kind: 'scope_unknown' });
  return { ...common, scope: sample.scope, scopeKey: hashKey('scope', sample.scope),
    streamState, unit: sample.unit, cents, amount: sample.amount, display };
}

export function differenceBetween(prior, next, intervalSeconds) {
  if (intervalSeconds * 1000 !== HOUR_MS) throw new Error('累计差值采样频率不是现有每小时配置');
  const hold = status => ({ status, advance: false, fact: null });
  const skip = status => ({ status, advance: true, fact: null });
  if (prior && next.sampledAt < prior.sampledAt) return hold('late');
  if (prior && next.sampledAt === prior.sampledAt)
    return hold(JSON.stringify(prior) === JSON.stringify(next) ? 'duplicate' : 'conflict');
  if (next.error) return skip('read_failed');
  if (next.streamState === 'ended') return skip('post_live');
  if (next.streamState !== 'live') return skip('unknown_version');
  if (!prior || prior.account !== next.account || prior.room !== next.room || prior.sessionKey !== next.sessionKey)
    return skip('baseline');
  if (prior.error) return skip('recovery');
  if (prior.streamState !== next.streamState) return skip('version_changed');
  if (prior.advertiserKey !== next.advertiserKey || prior.scopeKey !== next.scopeKey || prior.unit !== next.unit ||
      prior.metricKey !== next.metricKey || prior.source !== next.source) return skip('scope_changed');
  const start = Date.parse(prior.sampledAt), end = Date.parse(next.sampledAt);
  if (dayAt(start) !== dayAt(end)) return skip('day_boundary');
  if (next.cents < prior.cents) return skip('rollback');
  const durationMs = end - start;
  if (durationMs > HOUR_MS + MAX_WINDOW_DRIFT_MS) return skip('gap');
  if (durationMs < HOUR_MS - MAX_WINDOW_DRIFT_MS) return hold('too_soon');
  return { status: 'derived', advance: true, fact: {
    account: next.account, room: next.room, sessionKey: next.sessionKey, advertiserKey: next.advertiserKey,
    scopeKey: next.scopeKey, statisticalWindow: '已核验同户同场同口径的实际采样起止',
    platform: '巨量千川', source: CUMULATIVE_SOURCE, derivation: CUMULATIVE_SOURCE, grain: CUMULATIVE_GRAIN,
    metricKey: next.metricKey, metricName: '累计快照差值消耗', unit: next.unit, value: (next.cents - prior.cents) / 100,
    status: '已读取', valueKind: CUMULATIVE_SOURCE, version: CUMULATIVE_VERSION, streamState: '在播读数',
    windowStart: prior.sampledAt, windowEnd: next.sampledAt, sampledAt: next.sampledAt, durationMs,
    timeZone: CUMULATIVE_ZONE, windowKind: windowKindFor(prior.sampledAt, next.sampledAt),
  } };
}
