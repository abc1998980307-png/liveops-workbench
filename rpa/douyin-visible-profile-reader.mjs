import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { PROFILE_ID_RE, PROFILE_ORIGIN, ROOM_ORIGIN, unknownVisibleProfile, visibleProfilePageSnapshot } from './douyin-visible-profile.mjs';

const matchesTarget = (url, target) => url === target || url === `${target}/`;

function isCanonicalRoomUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.origin === ROOM_ORIGIN && /^\/\d{1,30}$/.test(url.pathname) && value === url.origin + url.pathname;
  } catch { return false; }
}

// Two settled DOM samples reduce the chance of interpreting a partially rendered
// profile. An absent marker is never evidence that an account is offline.
async function inspectPage(page, input, { authorizeNavigation, navigationTimeoutMs, renderTimeoutMs, settleMs }) {
  const target = input.roomUrl || input.profileUrl;
  try {
    authorizeNavigation(target);
    const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: navigationTimeoutMs });
    const status = response?.status();
    if ([401, 403, 429, 451].includes(status)) return { reason: 'access_restricted' };
    if (!response || status >= 400) return { reason: 'page_unavailable' };
    const expiresAt = Date.now() + renderTimeoutMs;
    let previous;
    for (;;) {
      const before = page.url();
      if (!matchesTarget(before, target)) return { reason: 'page_mismatch' };
      const snapshot = await page.evaluate(visibleProfilePageSnapshot, input);
      if (page.url() !== before) return { reason: 'page_mismatch' };
      if (['access_restricted', 'page_mismatch'].includes(snapshot.reason)) return snapshot;
      const stable = JSON.stringify(snapshot) === JSON.stringify(previous);
      const hasProfileSignal = input.phase === 'room' ?
        ['room_verified', 'room_not_live', 'room_owner_conflict', 'state_conflict'].includes(snapshot.reason) :
        snapshot.live || snapshot.offline || snapshot.roomUrl || snapshot.reason === 'state_conflict';
      if (hasProfileSignal && stable) return snapshot;
      if (Date.now() >= expiresAt) {
        if (stable || renderTimeoutMs === 0) return snapshot;
        return { reason: 'live_unconfirmed', nickname: snapshot.nickname === previous?.nickname ? snapshot.nickname : '' };
      }
      previous = snapshot;
      await delay(settleMs);
    }
  } catch {
    return { reason: 'page_unavailable' };
  }
}

export async function readVisibleProfile(page, expectedSecUserId, {
  authorizeNavigation = () => {}, navigationTimeoutMs = 7000, renderTimeoutMs = 2200, settleMs = 500,
} = {}) {
  if (typeof expectedSecUserId !== 'string' || !PROFILE_ID_RE.test(expectedSecUserId))
    return unknownVisibleProfile('invalid_profile');
  const profileUrl = `${PROFILE_ORIGIN}/user/${expectedSecUserId}`;
  const timeouts = { authorizeNavigation, navigationTimeoutMs, renderTimeoutMs, settleMs };
  const profile = await inspectPage(page, { expectedSecUserId, profileUrl, phase: 'profile' }, timeouts);
  const result = {
    ...unknownVisibleProfile(profile.reason),
    status: profile.live ? 'live' : profile.offline ? 'offline' : 'unknown',
    nickname: profile.nickname || '',
  };
  if (!profile.roomUrl) return result;
  // A value originating in a page snapshot is not itself authorization to visit it.
  if (!isCanonicalRoomUrl(profile.roomUrl)) return { ...result, status: 'unknown', reason: 'page_mismatch' };

  const room = await inspectPage(page, {
    expectedSecUserId, profileUrl, roomUrl: profile.roomUrl, phase: 'room',
  }, timeouts);
  if (room.reason === 'room_verified' && room.ownerVerified && room.live) {
    return { ...result, status: 'live', roomUrl: profile.roomUrl, roomOwnerVerified: true, reason: 'room_verified' };
  }
  if (['state_conflict', 'room_owner_conflict', 'room_not_live', 'page_mismatch'].includes(room.reason)) {
    return { ...result, status: 'unknown', reason: room.reason };
  }
  return profile.live ? result : { ...result, reason: room.reason };
}

export async function guardDocumentNavigation(context, page) {
  const session = await context.newCDPSession(page);
  const { frameTree } = await session.send('Page.getFrameTree');
  const mainFrameId = frameTree?.frame?.id;
  if (!mainFrameId) throw new Error('Document navigation guard could not identify the main frame');
  let target = '';
  // Playwright's route handler only sees the first URL of a redirect chain.
  // Pause document requests before they leave Chromium, including redirects.
  session.on('Fetch.requestPaused', ({ requestId, frameId, request: { url, method } }) => {
    const allowed = target && frameId === mainFrameId && method === 'GET' && matchesTarget(url, target);
    const command = allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest';
    const params = allowed ? { requestId } : { requestId, errorReason: 'BlockedByClient' };
    void session.send(command, params).catch(() => {});
  });
  await session.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] });
  return url => { target = url; };
}

async function readIsolatedProfile(expectedSecUserId) {
  if (!PROFILE_ID_RE.test(expectedSecUserId)) return unknownVisibleProfile('invalid_profile');
  // Use Playwright's own browser. A missing binary is a fixed failure, never a
  // reason to launch the user's Chrome, reuse a profile or start the collector.
  let browser;
  try {
    const modulePath = process.env.LIVEOPS_PLAYWRIGHT_MODULE;
    const { chromium } = modulePath ? await import(pathToFileURL(modulePath).href) : await import('playwright-core');
    browser = await chromium.launch({ headless: true, timeout: 8000, ignoreDefaultArgs: ['--disable-popup-blocking'] });
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 800 },
      acceptDownloads: false, serviceWorkers: 'block' });
    const page = await context.newPage();
    const authorizeNavigation = await guardDocumentNavigation(context, page);
    return await readVisibleProfile(page, expectedSecUserId, { authorizeNavigation });
  } catch {
    return unknownVisibleProfile('browser_unavailable');
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

async function readId() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk.toString('utf8');
    if (input.length > 202) return '';
  }
  return input.trim();
}

export async function readVisibleProfileEntry({ env = process.env, read = readId, resolve = readIsolatedProfile } = {}) {
  if (env.LIVEOPS_PROFILE_AUTO_READ !== '1') return unknownVisibleProfile('auto_read_disabled');
  try {
    return await resolve(await read());
  } catch {
    return unknownVisibleProfile('read_failed');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // Process output is reserved for the application result. No Playwright debug
  // trace, browser exception, or input is emitted as a diagnostic.
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  const result = await readVisibleProfileEntry();
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
