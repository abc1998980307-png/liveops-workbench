// These callbacks run in the official page, so they must not close over Node state.
export function qianchuanPageSignal(expectedAccount) {
  const visible = node => node.getClientRects().length > 0 &&
    getComputedStyle(node).visibility !== 'hidden';
  const text = document.body?.innerText || '';
  const lines = text.split('\n').map(line => line.trim());
  const inputs = [...document.querySelectorAll('input')].filter(visible);
  const hasSelection = (lines.includes('选择账户') || lines.includes('退出登录')) &&
    inputs.some(node => node.placeholder === '请输入账户名称/ID');
  if (/安全验证|人机验证|滑动验证|拖动滑块|操作过于频繁|访问受限|请完成.{0,8}验证|请进行.{0,8}验证/.test(text) ||
      (!hasSelection && /扫码登录|短信验证码|请输入验证码/.test(text)))
    return 'challenge';
  if (/无权访问|无权查看|没有.{0,6}权限|暂无.{0,6}权限|账户不可用|账号不可用|访问被拒绝|未被授权/.test(text))
    return 'forbidden';
  if (/登录.{0,4}失效|登录.{0,4}过期|请重新登录/.test(text) || (!hasSelection && inputs.some(node =>
    node.type === 'password' || /手机号|密码|邮箱/.test(node.placeholder || ''))))
    return 'needs_login';
  if (hasSelection) return 'selection';
  const visibleAccountIds = [...document.querySelectorAll('header,[role="banner"],nav,[role="navigation"]')]
    .filter(visible).flatMap(node => [...String(node.innerText || '').matchAll(
      /(?:账户|账号|广告主|当前户)\s*ID\s*[:：]\s*(\d{1,64})(?!\d)/g)].map(match => match[1]));
  if (expectedAccount && visibleAccountIds.some(id => id !== expectedAccount)) return 'account_mismatch';
  if (/首页|工作台|全域投放数据|直播数据|直播列表/.test(text)) return 'workspace';
  return 'unknown';
}

export function qianchuanCumulativePageValue({ accountId, roomId }) {
  const current = new URL(location.href);
  const accountKeys = current.searchParams.getAll('aavid');
  const cardReport = current.pathname === '/dataV3/roi2-live-analysis';
  if (current.origin !== 'https://qianchuan.jinritemai.com' ||
      (!cardReport && current.pathname !== '/dataV2/bidding/site-promotion') ||
      accountKeys.length !== 1 || accountKeys[0] !== accountId) return { state: 'account_mismatch' };
  const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
  const visible = node => node.getClientRects().length > 0 &&
    getComputedStyle(node).visibility !== 'hidden';
  const pageText = document.body?.innerText || '';
  if (!/直播列表|直播场次/.test(pageText)) return { state: 'scope_unknown' };
  if (cardReport) {
    const lines = text => String(text || '').split('\n').map(line => line.trim()).filter(Boolean);
    if (!lines(pageText).some(line =>
      /^展示本账号直播全域投放和和乘方直播投放的直播间数据，统计周期内有在播会将整场数据计入。?$/.test(line)))
      return { state: 'scope_unknown' };
    const ids = card => [...String(card.innerText || '').matchAll(/直播间\s*ID\s*[:：]?\s*(\d{1,30})(?![\w-])/gi)]
      .map(match => match[1]);
    const cards = [...document.querySelectorAll('article')].filter(visible).filter(card => ids(card).includes(roomId));
    if (cards.length !== 1 || ids(cards[0]).length !== 1) return { state: 'room_mismatch' };
    const content = lines(cards[0].innerText);
    const labels = content.filter(line => /^(直播中|已结束)$/.test(line));
    const values = content.flatMap((line, index) => /^整体消耗\s*[（(]元[）)]$/.test(line) ? [content[index + 1]] : []);
    if (labels.length !== 1 || values.length !== 1) return { state: 'scope_unknown' };
    const amount = values[0]?.match(/^(?:[¥￥]\s*)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)\s*元?$/);
    if (!amount) return { state: 'scope_unknown' };
    return { state: 'ok', amount: amount[1].replaceAll(',', ''), display: values[0],
      streamState: labels[0] === '直播中' ? 'live' : 'ended' };
  }
  const tables = [...document.querySelectorAll('table,[role="table"],[role="grid"]')].filter(visible);
  const candidates = [];
  let matchedRoom = false;
  for (const table of tables) {
    const rows = [...table.querySelectorAll('tr,[role="row"]')].filter(visible);
    const headerRows = rows.map(row => [...row.querySelectorAll('th,[role="columnheader"]')]
      .filter(visible).map(node => clean(node.innerText))).filter(headers => headers.length > 0);
    if (headerRows.length !== 1) continue;
    const headers = headerRows[0];
    const idColumns = headers.flatMap((header, idx) => /^(?:直播间|直播场次|场次)\s*ID$/i.test(header) ? [idx] : []);
    const wholeRoom = /^(?:全场|整场|本场|场次)(?:累计|总)消耗(?:\s*[（(]元[）)]|\s*[/／]\s*元)?$/;
    const cumulative = /^(?:(?:整体)?累计消耗|整体消耗(?:累计|[（(]累计[）)]))(?:\s*[（(]元[）)]|\s*[/／]\s*元)?$/;
    const caption = clean(table.querySelector('caption')?.innerText || table.getAttribute('aria-label'));
    const hasWholeRoomCaption = /^(?:全场|整场|本场|场次)(?:累计数据|累计指标|累计消耗)$/.test(caption);
    const spendColumns = headers.flatMap((header, idx) =>
      (wholeRoom.test(header) || (hasWholeRoomCaption && cumulative.test(header))) ? [idx] : []);
    const stateColumns = headers.flatMap((header, idx) => /^(?:直播|场次)?状态$/.test(header) ? [idx] : []);
    if (idColumns.length !== 1) continue;
    for (const row of rows) {
      const cells = [...row.querySelectorAll('td,[role="cell"],[role="gridcell"]')].filter(visible);
      if (cells.length !== headers.length || clean(cells[idColumns[0]].innerText) !== roomId) continue;
      matchedRoom = true;
      if (spendColumns.length !== 1 || stateColumns.length > 1) continue;
      const raw = clean(cells[spendColumns[0]].innerText);
      const heading = headers[spendColumns[0]];
      const [label] = stateColumns.map(idx => clean(cells[idx].innerText));
      const streamState = /^(直播中|开播中|正在直播)$/.test(label) ? 'live' :
        /^(已结束|已下播|直播结束)$/.test(label) ? 'ended' : 'unknown';
      candidates.push({ raw, yuan: /[（(/／]\s*元/.test(heading), streamState });
    }
  }
  if (!matchedRoom || candidates.length > 1) return { state: 'room_mismatch' };
  if (!candidates.length) return { state: 'scope_unknown' };
  const { raw, yuan, streamState } = candidates[0];
  const match = raw.match(/^(¥|￥)?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)\s*(元)?$/);
  if (!match || (!yuan && !match[1] && !match[3])) return { state: 'scope_unknown' };
  return { state: 'ok', amount: match[2].replaceAll(',', ''), display: raw, streamState };
}
