import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HOME, ORIGIN, CollectError, taskUrl, validateResponse } from './model.mjs';
import { profilePayloadFromPage, extractProfileCandidates } from './douyin-profile.mjs';
import { qianchuanCumulativePageValue, qianchuanPageSignal } from './qianchuan-page.mjs';
import { browserExecutable } from './platform.mjs';

export const LOGIN_PROVIDERS = Object.freeze({
  qianchuan: 'https://qianchuan.jinritemai.com/',
});

export function providerLoginUrl(provider) {
  if (!Object.hasOwn(LOGIN_PROVIDERS, provider)) throw new CollectError('不支持的登录平台');
  return LOGIN_PROVIDERS[provider];
}

export function qianchuanLoginState(pages) {
  if (pages.some(page => ['https://qianchuan.jinritemai.com', 'https://business.oceanengine.com'].includes(page.origin) &&
      page.pathname === '/login' && (page.hasSelectAccount || page.hasLogoutControl) &&
      (page.hasAccountSearch || page.hasAccountRows))) return 'logged_in';
  if (pages.some(page => page.origin === 'https://business.oceanengine.com' &&
      page.pathname === '/ebp/account-manage/ecp/bidding/universe/account' &&
      page.hasAccountControl && page.hasHomeContent)) return 'logged_in';
  if (pages.some(page => page.origin === 'https://qianchuan.jinritemai.com' &&
      page.pathname === '/home' && page.hasWorkspaceText && page.hasHomeContent)) return 'logged_in';
  if (pages.some(page => page.origin === 'https://qianchuan.jinritemai.com' &&
      QIANCHUAN_REPORTS.includes(page.pathname) && page.hasWorkspaceText &&
      page.hasHomeContent && !page.hasLoginInput)) return 'logged_in';
  // An open official workspace can still be loading while an older login tab remains.
  if (pages.some(page => QIANCHUAN_ORIGINS.includes(page.origin) && page.pathname !== '/login'))
    return 'unknown';
  if (pages.some(page => ['https://qianchuan.jinritemai.com', 'https://business.oceanengine.com'].includes(page.origin) &&
      page.pathname === '/login' && !page.hasSelectAccount && !page.hasLogoutControl &&
      page.hasLoginInput)) return 'needs_login';
  return 'unknown';
}

const QIANCHUAN_ORIGINS = ['https://qianchuan.jinritemai.com', 'https://business.oceanengine.com'];
const QIANCHUAN_PROVIDER = 'provider-qianchuan';
const QIANCHUAN_CARD_REPORT = '/dataV3/roi2-live-analysis';
const QIANCHUAN_REPORTS = ['/dataV2/bidding/site-promotion', QIANCHUAN_CARD_REPORT];
const QIANCHUAN_WORKSPACE = ['/home', ...QIANCHUAN_REPORTS];
const ACCOUNT_SELECTION_INPUT = 'input[placeholder="请输入账户名称/ID"]';
const qianchuanBlocked = Object.freeze({
  challenge: '千川要求扫码、验证码或安全验证，已停止采样。',
  needs_login: '千川会话需要登录或已失效，已停止采样。',
  forbidden: '当前千川会话未获已保存账户或报表的访问权限，已停止采样。',
});
function assertQianchuanNotBlocked(state) {
  if (Object.hasOwn(qianchuanBlocked, state)) throw new CollectError(qianchuanBlocked[state], state);
}
function exactQianchuanWorkspace(url, accountId) {
  const ids = url.searchParams.getAll('aavid');
  return url.origin === QIANCHUAN_ORIGINS[0] && QIANCHUAN_WORKSPACE.includes(url.pathname) &&
    ids.length === 1 && ids[0] === accountId;
}
async function readQianchuanSignal(page, accountId) {
  if (!page || page.isClosed()) return 'unknown';
  const url = new URL(page.url());
  if (!QIANCHUAN_ORIGINS.includes(url.origin)) return 'unknown';
  if (/\/(?:captcha|challenge|verify|security-check)(?:\/|$)/i.test(url.pathname)) return 'challenge';
  const state = await page.evaluate(qianchuanPageSignal, accountId).catch(() => null);
  if (state === 'workspace' && url.pathname === '/login') return 'needs_login';
  if (state !== 'selection' && /\/(?:signin|passport\/login)(?:\/|$)/i.test(url.pathname)) return 'needs_login';
  return state || 'unknown';
}
const isQianchuanLoginPage = page => {
  const url = new URL(page.url());
  return QIANCHUAN_ORIGINS.includes(url.origin) && url.pathname === '/login';
};

async function isAccountSelectionPage(page) {
  if (!isQianchuanLoginPage(page)) return false;
  return page.evaluate(() => {
    const lines = (document.body?.innerText || '').split('\n').map(line => line.trim());
    const search = [...document.querySelectorAll('input')].some(el =>
      el.placeholder === '请输入账户名称/ID' && el.getClientRects().length > 0);
    return (lines.includes('选择账户') || lines.includes('退出登录')) && search;
  }).catch(() => false);
}

export class BrowserEngine {
  constructor(root, onClosed) { this.root = root; this.onClosed = onClosed; this.sessions = new Map(); this.launches = new Map(); this.profileSession = null; this.profileLaunch = null; this.profileQueue = Promise.resolve(); this.qianchuanQueue = Promise.resolve(); this.lastQianchuanSuccessAt = null; this.stopping = false; }
  async session(id, { existingOnly = false } = {}) {
    let session = this.sessions.get(id);
    if (!session) {
      let pending = this.launches.get(id);
      if (!pending) {
        pending = this.launch(id, { existingOnly }).finally(() => this.launches.delete(id));
        this.launches.set(id, pending);
      }
      session = await pending;
    }
    if (session.page.isClosed()) session.page = await session.context.newPage();
    return session;
  }
  async open(id, foreground = false) {
    const session = await this.session(id);
    if (session.page.url() === 'about:blank') await session.page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (foreground) await session.page.bringToFront();
    return session;
  }
  async openProviderLogin(provider) {
    const url = providerLoginUrl(provider);
    const session = await this.session(`provider-${provider}`);
    const pages = session.context.pages().filter(page => !page.isClosed());
    const selectionPages = await Promise.all(pages.map(async page =>
      await isAccountSelectionPage(page) ? page : null));
    const accountPage = pages.find(page => {
      const current = new URL(page.url());
      return current.origin === 'https://business.oceanengine.com' &&
        current.pathname === '/ebp/account-manage/ecp/bidding/universe/account';
    });
    const workspacePage = pages.find(page => {
      const current = new URL(page.url());
      return current.origin === QIANCHUAN_ORIGINS[0] && QIANCHUAN_WORKSPACE.includes(current.pathname);
    });
    const loginPage = pages.find(page => {
      const current = new URL(page.url());
      return ['https://qianchuan.jinritemai.com', 'https://business.oceanengine.com'].includes(current.origin) &&
        current.pathname === '/login';
    });
    session.page = selectionPages.find(Boolean) || accountPage || workspacePage || loginPage || session.page;
    if (session.page.url() === 'about:blank' ||
        !['https://qianchuan.jinritemai.com', 'https://business.oceanengine.com'].includes(new URL(session.page.url()).origin)) {
      await session.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    }
    await session.page.bringToFront();
    return { opened: true, provider };
  }
  async qianchuanStatus() {
    const session = this.sessions.get('provider-qianchuan');
    if (!session) return { state: 'unknown', lastSuccessAt: this.lastQianchuanSuccessAt };
    const pages = await Promise.all(session.context.pages().filter(page => !page.isClosed()).map(async page => {
      const current = new URL(page.url());
      if (!['https://qianchuan.jinritemai.com', 'https://business.oceanengine.com'].includes(current.origin))
        return { origin: current.origin, pathname: current.pathname };
      const signals = await page.evaluate(() => ({
        hasTextInput: [...document.querySelectorAll('input[type="text"],input[type="email"],input[type="tel"],input[type="password"]')].some(el =>
          el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'),
        hasLoginInput: [...document.querySelectorAll('input')].some(el =>
          el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' &&
          (['password', 'email'].includes(el.type) || /密码|邮箱|手机号|验证码/.test(el.placeholder || ''))),
        hasAccountSearch: [...document.querySelectorAll('input')].some(el =>
          el.placeholder === '请输入账户名称/ID' && el.getClientRects().length > 0),
        hasSelectAccount: (document.body?.innerText || '').split('\n').some(line => line.trim() === '选择账户'),
        hasLogoutControl: (document.body?.innerText || '').split('\n').some(line => line.trim() === '退出登录'),
        hasAccountRows: /(?:^|\n)\s*ID\s*[:：]\s*\d{1,64}(?=\s*(?:\n|$))/m.test(document.body?.innerText || ''),
        hasWorkspaceText: /首页|工作台|推广|投放|计划/.test(document.body?.innerText || ''),
        hasAccountControl: [...document.querySelectorAll('button,[role="button"]')].some(el =>
          el.innerText?.trim() === '账户' && el.getClientRects().length > 0),
        hasHomeContent: (document.body?.innerText || '').includes('首页'),
      })).catch(() => ({}));
      return { origin: current.origin, pathname: current.pathname, ...signals };
    }));
    const checkedAt = new Date().toISOString();
    const state = qianchuanLoginState(pages);
    if (state === 'logged_in') this.lastQianchuanSuccessAt = checkedAt;
    return { state, checkedAt, lastSuccessAt: this.lastQianchuanSuccessAt,
      pages: pages.map(page => ({ ...page, pathname: page.pathname.replace(/\d+/g, '[已隐藏]') })) };
  }
  async checkQianchuanLogin() {
    const session = await this.session('provider-qianchuan');
    const current = await this.qianchuanStatus();
    if (current.state !== 'unknown') return current;
    if (session.context.pages().some(page => {
      if (page.isClosed()) return false;
      const url = new URL(page.url());
      return QIANCHUAN_ORIGINS.includes(url.origin);
    })) return current;
    if (session.page.url() !== 'about:blank') return current;
    await session.page.goto(providerLoginUrl('qianchuan'), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await session.page.waitForURL(url => url.origin === 'https://business.oceanengine.com' &&
      url.pathname === '/ebp/account-manage/ecp/bidding/universe/account', { timeout: 6000 }).catch(() => {});
    return this.qianchuanStatus();
  }
  async enterQianchuanAccount(accountId) {
    return this.withQianchuanAccount(accountId, page => {
      const current = new URL(page.url());
      return { entered: true, origin: current.origin, pathname: current.pathname };
    });
  }
  withQianchuanAccount(accountId, run, { preferReport = false } = {}) {
    const task = this.qianchuanQueue.then(async () => {
      if (this.stopping) throw new CollectError('千川采集会话正在关闭。', 'read_failed');
      try { return await run(await this.confirmOrEnterQianchuanAccount(accountId, { preferReport })); }
      catch (error) {
        if (error instanceof CollectError) throw error;
        // Playwright errors can include the page URL and locator operation arguments.
        throw new CollectError('千川官方页面操作失败，已停止采样。', 'read_failed');
      }
    });
    this.qianchuanQueue = task.catch(() => {});
    return task;
  }
  async confirmOrEnterQianchuanAccount(accountId, { preferReport = false } = {}) {
    if (typeof accountId !== 'string' || !/^\d{1,64}$/.test(accountId))
      throw new CollectError('未找到可用的已保存千川账户 ID。', 'account_unconfigured');
    const session = await this.session(QIANCHUAN_PROVIDER, { existingOnly: true });
    const open = session.context.pages().filter(page => !page.isClosed());
    const pages = [session.page, ...open.filter(page => page !== session.page)];
    const pageStates = [];
    let verified = null;
    for (const page of pages) {
      const state = await readQianchuanSignal(page, accountId);
      if (page === session.page) assertQianchuanNotBlocked(state);
      const url = new URL(page.url());
      if (state === 'account_mismatch' && exactQianchuanWorkspace(url, accountId))
        throw new CollectError('千川页面显示的账户 ID 与已保存账户不一致，已停止采样。', 'account_mismatch');
      if (state === 'workspace' && exactQianchuanWorkspace(url, accountId)) {
        if (!preferReport || QIANCHUAN_REPORTS.includes(url.pathname)) {
          session.page = page;
          return page;
        }
        verified ??= page;
      }
      pageStates.push({ page, url, state });
    }
    if (verified) {
      session.page = verified;
      return verified;
    }
    let page = pageStates.find(entry => entry.state === 'selection' && isQianchuanLoginPage(entry.page))?.page;
    if (!page) {
      const workspace = pageStates.find(entry => ['workspace', 'account_mismatch'].includes(entry.state) &&
        ((entry.url.origin === QIANCHUAN_ORIGINS[0] && QIANCHUAN_WORKSPACE.includes(entry.url.pathname)) ||
        (entry.url.origin === QIANCHUAN_ORIGINS[1] &&
          entry.url.pathname === '/ebp/account-manage/ecp/bidding/universe/account')));
      page = workspace?.page;
      if (!page && session.page.url() === 'about:blank' &&
          !pageStates.some(entry => QIANCHUAN_ORIGINS.includes(entry.url.origin))) page = session.page;
      if (!page) {
        for (const { state } of pageStates) assertQianchuanNotBlocked(state);
        throw new CollectError('无法确认已有千川登录态或当前户，已停止采样。', 'account_mismatch');
      }
      await page.goto(new URL('/login', providerLoginUrl('qianchuan')).href,
        { waitUntil: 'domcontentloaded', timeout: 12000 });
      await page.locator(ACCOUNT_SELECTION_INPUT).waitFor({ state: 'visible', timeout: 6500 }).catch(() => {});
    }
    session.page = page;
    const selected = await this.enterQianchuanAccountPage(page, accountId, session.context);
    session.page = selected;
    return selected;
  }
  async enterQianchuanAccountPage(page, accountId, context) {
    const state = await readQianchuanSignal(page, accountId);
    assertQianchuanNotBlocked(state);
    if (state !== 'selection' || !isQianchuanLoginPage(page)) {
      if (isQianchuanLoginPage(page)) throw new CollectError(qianchuanBlocked.needs_login, 'needs_login');
      throw new CollectError('当前窗口不是可核验的千川官方“选择账户”页。', 'account_mismatch');
    }
    try {
      await page.locator(ACCOUNT_SELECTION_INPUT).fill(accountId, { timeout: 6000 });
      await page.waitForFunction(id =>
        [...document.querySelectorAll('body *')].some(el =>
          el.getClientRects().length > 0 &&
          [...String(el.innerText || '').matchAll(/(?:^|\n)\s*ID\s*[:：]\s*(\d{1,64})(?=\s*(?:\n|$))/g)]
            .some(match => match[1] === id)), accountId, { timeout: 6000 }).catch(() => {});
      assertQianchuanNotBlocked(await readQianchuanSignal(page, accountId));
      const target = await page.evaluate(id => {
        const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
        const ids = text => [...String(text || '').matchAll(/(?:^|\n)\s*ID\s*[:：]\s*(\d{1,64})(?=\s*(?:\n|$))/g)]
          .map(match => match[1]);
        const matches = [...document.querySelectorAll('body *')].filter(el =>
          visible(el) && ids(el.innerText).includes(id) &&
          ![...el.children].some(child => visible(child) && ids(child.innerText).includes(id)));
        document.querySelectorAll('[data-liveops-qianchuan-target]').forEach(el =>
          el.removeAttribute('data-liveops-qianchuan-target'));
        if (matches.length === 1) matches[0].setAttribute('data-liveops-qianchuan-target', 'true');
        return matches.length;
      }, accountId);
      if (target === 0) throw new CollectError('选户列表未找到已保存的当前户 ID，或当前会话无权访问。', 'forbidden');
      if (target !== 1) throw new CollectError('选户列表中该户 ID 出现多次，已停止进入。', 'account_mismatch');
      const priorPages = new Set(context.pages());
      const popup = page.waitForEvent?.('popup', { timeout: 9000 }).catch(() => null);
      await page.locator('[data-liveops-qianchuan-target="true"]').click({ timeout: 6000 });
      await page.waitForURL(url => QIANCHUAN_ORIGINS.includes(url.origin) && url.pathname !== '/login',
        { timeout: 7000 }).catch(() => {});
      const candidates = new Set([page, ...context.pages().filter(candidate => !priorPages.has(candidate))]);
      if (candidates.size === 1 && !exactQianchuanWorkspace(new URL(page.url()), accountId) && popup) {
        const opened = await popup;
        if (opened) candidates.add(opened);
      }
      let verified = null;
      let wrongAccount = false;
      for (const candidate of candidates) {
        if (candidate.isClosed()) continue;
        await candidate.waitForFunction(() => /首页|工作台|全域投放数据|直播数据|安全验证|无权访问|请重新登录/
          .test(document.body?.innerText || ''), undefined, { timeout: 3500 }).catch(() => {});
        const signal = await readQianchuanSignal(candidate, accountId);
        assertQianchuanNotBlocked(signal);
        const url = new URL(candidate.url());
        if (signal === 'account_mismatch' || (QIANCHUAN_WORKSPACE.includes(url.pathname) &&
            url.searchParams.has('aavid') && !exactQianchuanWorkspace(url, accountId))) wrongAccount = true;
        if (signal === 'workspace' && exactQianchuanWorkspace(url, accountId)) verified = candidate;
      }
      if (wrongAccount) throw new CollectError('千川当前页与已保存账户 ID 不完全一致，已停止采样。', 'account_mismatch');
      if (verified) return verified;
      throw new CollectError('千川未确认进入工作台或无法核验当前户 ID，已停止采样。', 'account_mismatch');
    } catch (error) {
      if (error instanceof CollectError) throw error;
      throw new CollectError('千川选户操作失败，请检查官方页面后重试。', 'read_failed');
    }
  }
  async qianchuanCumulativeSpend(accountId, room) {
    if (typeof room?.id !== 'string' || !/^\d{1,30}$/.test(room.id))
      throw new CollectError('无法核验千川直播场次，已停止采样。', 'room_mismatch');
    return this.withQianchuanAccount(accountId, async page => {
      if (!QIANCHUAN_REPORTS.includes(new URL(page.url()).pathname)) {
        const { links, invalid } = await page.evaluate(({ paths, expected }) => {
          const candidates = [...document.querySelectorAll('a[href]')]
            .filter(node => node.getClientRects().length > 0 &&
              getComputedStyle(node).visibility !== 'hidden' &&
              /^(?:直播数据|直播列表|直播分析|全域投放数据)$/.test(node.innerText?.trim()))
            .map(node => new URL(node.href)).filter(url => paths.includes(url.pathname));
          const valid = candidates.filter(url => {
            const ids = url.searchParams.getAll('aavid');
            return url.origin === location.origin &&
              (ids.length === 0 || (ids.length === 1 && ids[0] === expected));
          });
          return { links: [...new Set(valid.map(url => url.href))], invalid: candidates.length !== valid.length };
        }, { paths: QIANCHUAN_REPORTS, expected: accountId });
        if (invalid || links.length > 1)
          throw new CollectError('千川当前户工作台没有可唯一核验的直播数据入口。', 'scope_unknown');
        const reportUrl = new URL(links[0] || QIANCHUAN_CARD_REPORT, QIANCHUAN_ORIGINS[0]);
        if (!links.length) reportUrl.searchParams.set('aavid', accountId);
        if (reportUrl.origin !== QIANCHUAN_ORIGINS[0] || !QIANCHUAN_REPORTS.includes(reportUrl.pathname))
          throw new CollectError('千川直播数据入口不是已知的官方页面。', 'scope_unknown');
        const response = await page.goto(reportUrl.href, { waitUntil: 'domcontentloaded', timeout: 12000 });
        const status = response?.status();
        if (status === 401) assertQianchuanNotBlocked('needs_login');
        if (status === 403) assertQianchuanNotBlocked('forbidden');
        if (status === 429) assertQianchuanNotBlocked('challenge');
        await page.waitForFunction(() => {
          const text = document.body?.innerText || '';
          if (/安全验证|验证码|请重新登录|无权访问|暂无数据/.test(text)) return true;
          if ([...document.querySelectorAll('article')].some(card =>
            card.getClientRects().length > 0 && /直播间\s*ID/.test(card.innerText || ''))) return true;
          return [...document.querySelectorAll('table,[role="table"],[role="grid"]')].some(table =>
            [...table.querySelectorAll('tr,[role="row"]')].some(row =>
              row.getClientRects().length > 0 && row.querySelectorAll('td,[role="cell"],[role="gridcell"]').length > 0));
        }, undefined, { timeout: 6000 }).catch(() => {});
      }
      const signal = await readQianchuanSignal(page, accountId);
      assertQianchuanNotBlocked(signal);
      const report = new URL(page.url());
      if (signal !== 'workspace' || !exactQianchuanWorkspace(report, accountId) ||
          !QIANCHUAN_REPORTS.includes(report.pathname))
        throw new CollectError('千川采样页与已保存账户 ID 不完全一致，已停止采样。', 'account_mismatch');
      const result = await page.evaluate(qianchuanCumulativePageValue, { accountId, roomId: room.id });
      const sampledAt = new Date().toISOString();
      const after = await readQianchuanSignal(page, accountId);
      assertQianchuanNotBlocked(after);
      if (after !== 'workspace' || !exactQianchuanWorkspace(new URL(page.url()), accountId) ||
          new URL(page.url()).pathname !== report.pathname || result?.state === 'account_mismatch')
        throw new CollectError('千川采样页的账户已变化，已丢弃本次读取。', 'account_mismatch');
      if (result?.state === 'room_mismatch')
        throw new CollectError('千川页面未提供与目标同一场次的唯一可见记录。', 'room_mismatch');
      if (result?.state !== 'ok')
        throw new CollectError('千川官方页未提供可核验的同场累计消耗与金额单位。', 'scope_unknown');
      return { roomId: room.id, amount: result.amount, unit: '元', sampledAt,
        scope: report.pathname === QIANCHUAN_CARD_REPORT ?
          'qianchuan-visible-room-total-v3-cards' : 'qianchuan-visible-room-total-v1',
        streamState: result.streamState, accountVerified: true };
    }, { preferReport: true });
  }
  async launch(id, { existingOnly = false } = {}) {
    const profile = path.join(this.root, 'profiles', id);
    // The profile was created by the existing user login flow. Never create one for a sample.
    if (existingOnly && (!fs.existsSync(path.join(profile, 'Local State')) ||
        !fs.existsSync(path.join(profile, 'Default', 'Preferences'))))
      throw new CollectError('未找到既有的千川浏览器会话，已停止采样。', 'needs_login');
    const modulePath = process.env.LIVEOPS_PLAYWRIGHT_MODULE;
    if (!modulePath || !fs.existsSync(modulePath)) throw new CollectError('浏览器采集组件未安装，请运行本地启动脚本。');
    const { chromium } = await import(pathToFileURL(modulePath).href);
    const executablePath = browserExecutable();
    if (!executablePath || !fs.existsSync(executablePath))
      throw new CollectError('未找到 Chrome 或 Edge，请安装浏览器或设置 LIVEOPS_CHROME。');
    if (!existingOnly) fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    const context = await chromium.launchPersistentContext(profile, {
      executablePath,
      headless: false, viewport: null, acceptDownloads: false,
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    const session = { context, page: context.pages()[0] || await context.newPage() };
    this.sessions.set(id, session);
    context.on('close', () => {
      if (this.sessions.get(id) === session) this.sessions.delete(id);
      if (!this.stopping && !id.startsWith('provider-')) this.onClosed(id);
    });
    return session;
  }
  async request(id, task, room) {
    const session = await this.open(id);
    const current = new URL(session.page.url());
    const officialLoginHost = /(^|\.)(?:jinritemai|douyin)\.com$/i.test(current.hostname);
    if (officialLoginHost && /\/(?:login|signin|scan|qrcode)(?:\/|$)/i.test(current.pathname))
      throw new CollectError('罗盘窗口正在等待登录或扫码。', 'scan');
    if (current.origin !== ORIGIN) {
      throw new CollectError('罗盘页面仍在加载，稍后重试。', 'loading');
    }
    const response = await session.page.evaluate(async url => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch(url, { credentials: 'include', signal: controller.signal, headers: { Accept: 'application/json' } });
        const text = await res.text();
        if (text.length > 4 * 1024 * 1024) return { status: 413, body: null };
        let body; try { body = JSON.parse(text); } catch { body = null; }
        return { status: res.status, body };
      } catch (error) { return { status: 0, message: error.name === 'AbortError' ? '请求超时，请检查网络后重试。' : '网页请求失败，请检查浏览器和网络。' }; }
      finally { clearTimeout(timer); }
    }, taskUrl(task, room));
    if (!response.status) throw new CollectError(response.message, 'network');
    return validateResponse(response);
  }
  async lookupProfile(secUserId) {
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(String(secUserId))) throw new CollectError('抖音主页 ID 无效。');
    const request = this.profileQueue.then(() => this.readProfile(secUserId));
    this.profileQueue = request.catch(() => {});
    return request;
  }
  async openProfileReader() {
    if (this.profileSession?.browser.isConnected()) return this.profileSession;
    if (!this.profileLaunch) {
      this.profileLaunch = (async () => {
        const modulePath = process.env.LIVEOPS_PLAYWRIGHT_MODULE;
        if (!modulePath || !fs.existsSync(modulePath)) throw new CollectError('浏览器采集组件未安装，请运行本地启动脚本。');
        const { chromium } = await import(pathToFileURL(modulePath).href);
        const executablePath = browserExecutable();
        if (!executablePath || !fs.existsSync(executablePath))
          throw new CollectError('未找到 Chrome 或 Edge，请安装浏览器或设置 LIVEOPS_CHROME。');
        const browser = await chromium.launch({
          executablePath,
          headless: true,
          args: ['--no-first-run', '--no-default-browser-check'],
        });
        const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } });
        const page = await context.newPage();
        page.setDefaultNavigationTimeout(30000);
        this.profileSession = { browser, context, page };
        return this.profileSession;
      })().finally(() => { this.profileLaunch = null; });
    }
    return this.profileLaunch;
  }
  async readProfile(secUserId) {
    const { page } = await this.openProfileReader();
    const profileUrl = `https://www.douyin.com/user/${encodeURIComponent(secUserId)}`;
    try {
      await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (new URL(page.url()).origin !== 'https://www.douyin.com') throw new CollectError('抖音主页跳转到了非抖音页面，已停止检测。');
      const response = await page.evaluate(async userId => {
        const url = new URL('/aweme/v1/web/user/profile/other/', window.location.origin);
        url.searchParams.set('device_platform', 'webapp');
        url.searchParams.set('aid', '6383');
        url.searchParams.set('sec_user_id', userId);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        try {
          const res = await fetch(url.href, { credentials: 'include', signal: controller.signal, headers: { Accept: 'application/json, text/plain, */*' } });
          const rawText = await res.text();
          return { status: res.status, rawText: rawText.length <= 2 * 1024 * 1024 ? rawText : null, tooLarge: rawText.length > 2 * 1024 * 1024 };
        } catch (error) {
          return { status: 0, message: error.name === 'AbortError' ? '抖音主页请求超时。' : '抖音主页请求失败，请检查网络。' };
        } finally { clearTimeout(timer); }
      }, secUserId);
      if ([401, 403].includes(response.status)) throw new CollectError('抖音限制了主页查询，请稍后重试。');
      if (response.status === 429) throw new CollectError('抖音主页查询触发限流，请稍后重试。');
      if (response.tooLarge) throw new CollectError('抖音主页响应过大，已停止处理。');
      if (typeof response.rawText === 'string') {
        try {
          const parsed = JSON.parse(response.rawText);
          if (response.status === 200 && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const code = parsed.status_code ?? parsed.code;
            const user = parsed.user;
            if ((code != null && String(code) !== '0') || (user && Object.hasOwn(user, 'room_data') && user.room_data !== null)) {
              return { rawJson: response.rawText };
            }
          }
        } catch {}
      }
      const candidates = await page.evaluate(extractProfileCandidates);
      const payload = profilePayloadFromPage(candidates, secUserId);
      if (payload) return payload;
      throw new CollectError(response.message || '无法从抖音主页确认直播状态。');
    } catch (error) {
      if (error instanceof CollectError) throw error;
      const message = String(error.message || '抖音主页读取失败').replace(/https?:\/\/\S+/g, '抖音主页').slice(0, 180);
      throw new CollectError(message);
    }
  }
  async close() {
    this.stopping = true;
    await this.qianchuanQueue;
    await Promise.allSettled([...this.launches.values()]);
    await Promise.allSettled([...this.sessions.values()].map(s => s.context.close()));
    this.sessions.clear();
    if (this.profileLaunch) await Promise.allSettled([this.profileLaunch]);
    if (this.profileSession) await this.profileSession.browser.close().catch(() => {});
    this.profileSession = null;
  }
}
