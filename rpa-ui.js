(() => {
  let state = null, selected = localStorage.getItem('rpaAccount') || '', room = '', metric = 'online_user_cnt';
  let loading = null, detailVersion = 0, currentDetail = null, actionBusy = false, renderedAccount = '';
  let roomPage = 0, roomList = null, roomListVersion = 0;
  let historySummary = null, summaryKey = '', summaryVersion = 0;
  let egoLoading = null;
  let qianchuanState = 'unknown', qianchuanLoading = null;
  let coverageUnavailable = false, qianchuanCheckUnavailable = false;
  let qianchuanAccount = null, qianchuanAccountLoading = null;
  let credentials = null, credentialsLoading = null;
  let workspaceView = 'settings';
  let platformFilter = 'all', roomPlatformFilter = 'all', roomAccounts = new Set(), roomAccountsInitialized = false, roomPageView = 0, chartMode = 'chart', aggregationMode = 'exact';
  let roomSort = 'startedAt', roomSortDirection = 'desc';
  let rangePreset = '30', rangeStart = '', rangeEnd = '', omitLiveRooms = false, exactValues = false;
  let customMetrics = ['watch_ucnt', 'pay_ucnt', 'pay_combo_cnt', 'pay_amt', 'refund_cnt', 'real_refund_amt'];
  let roomDetails = new Map(), roomDetailLoads = new Set(), roomViewBusy = false;
  let accountSummaries = new Map(), summaryLoads = new Set();
  let roomWorkspaceData = null, roomWorkspaceKey = '', roomWorkspaceLoadingKey = '', roomWorkspaceError = '';
  const VIEW_PAGE_SIZE = 30;
  const PLATFORM_FILTERS = [
    ['all', '全部'], ['douyin_ecom', '抖音电商'], ['douyin_local', '抖音本地生活'],
    ['kuaishou', '快手'], ['video_account', '视频号'], ['xiaohongshu', '小红书'],
  ];
  const ROOM_METRICS = [
    ['watch_ucnt', '进入直播间人次', '人次'], ['pay_ucnt', '支付人数', '人'],
    ['pay_combo_cnt', '成交订单', '单'], ['pay_amt', '成交金额', '元'],
    ['follow_anchor_ucnt', '新增关注', '人'],
    ['refund_cnt', '退款笔数', '笔'], ['real_refund_amt', '退款金额', '元'],
  ];
  const $ = id => document.getElementById(id);
  const labels = { ready:'同步正常', needs_login:'需要登录', paused:'同步已暂停', partial:'部分数据失败', error:'同步失败', rate_limited:'等待重试', account_changed:'身份不一致', loading:'页面加载中', network:'网络待重试', non_json:'数据待重试', forbidden:'无数据权限', identity_unknown:'身份待确认' };
  const qianchuanLabels = { logged_in:'已登录', needs_login:'需要登录', unknown:'待确认' };
  const date = value => value ? new Date(value).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}) : '尚未同步';
  const verified = a => !!a?.observedName && !!a?.verifiedAt && a.observedUidMatchesStored !== false &&
    !['needs_login', 'account_changed'].includes(a.state);
  const uncertain = a => ['loading', 'network', 'non_json', 'forbidden', 'identity_unknown'].includes(a?.state);
  const sessionStatus = a => a?.state === 'needs_login' ? '需要登录' : uncertain(a) ? '暂无法确认' : verified(a) ? '已登录' : '待确认';
  const identityStatus = a => a?.state === 'account_changed' ? '身份不一致' : verified(a) ? uncertain(a) ? '上次已核验' : '已核验' : '尚未核验';
  const compassSummary = a => a?.state === 'needs_login' ? '需要登录' :
    a?.state === 'account_changed' ? '身份不一致，同步已暂停' :
    uncertain(a) ? `会话待确认、同步已${a.enabled ? '开启' : '暂停'}` :
    verified(a) && !a.enabled ? '已登录、同步已暂停' :
    verified(a) && a.enabled ? '已登录、同步已开启' :
    a ? labels[a.state] || '登录状态待确认' : '待连接';
  const chip = account => `<span class="rpa-chip ${esc(account.state)}">${esc(account.busy || account.historyBusy ? '正在同步…' : compassSummary(account))}</span>`;
  const value = item => item ? `${esc(item.display)}${item.unit ? ' ' + esc(item.unit) : ''}` : '—';
  const account = () => state?.accounts.find(a => a.id === selected);
  const retryAfter = a => {
    const deadlines = [a?.retryAfter, a?.historyBatch?.status === 'rate_limited' ? a.historyBatch.retryAfter : null]
      .filter(value => value && Date.parse(value) > Date.now());
    return deadlines.sort((left, right) => Date.parse(right) - Date.parse(left))[0] || null;
  };
  const roomState = r => r.state === 'live' ? '直播中' : r.state === 'ended' ? '已结束' : '状态待确认';
  function status(message, error = false) { $('rpaStatus').textContent = message; $('rpaStatus').classList.toggle('error', error); }

  const dateKey = value => {
    if (!value) return '';
    const text = String(value);
    if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? '' : new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Shanghai'}).format(parsed);
  };
  const localISODate = value => {
    const d = new Date(value);
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  };
  const addDays = (value, amount) => { const d = new Date(`${value}T12:00:00`); d.setDate(d.getDate()+amount); return localISODate(d); };
  function setRangePreset(preset) {
    const today = localISODate(new Date());
    rangePreset = preset;
    if (preset === 'today') rangeStart = rangeEnd = today;
    else if (preset === 'yesterday') rangeStart = rangeEnd = addDays(today, -1);
    else if (preset === '7') rangeStart = addDays(today, -6), rangeEnd = today;
    else if (preset === '30') rangeStart = addDays(today, -29), rangeEnd = today;
    else if (preset === 'week') {
      const weekday = new Date(`${today}T12:00:00`).getDay() || 7;
      rangeStart = addDays(today, 1-weekday); rangeEnd = today;
    } else if (preset === 'month') rangeStart = `${today.slice(0,7)}-01`, rangeEnd = today;
  }
  function effectiveRange() {
    const bounds = state?.historyBounds || {};
    return { start: rangeStart || bounds.earliest || addDays(localISODate(new Date()), -29), end: rangeEnd || bounds.latest || localISODate(new Date()) };
  }
  function allStoredRooms(accountId) {
    const map = roomDetails.get(`rooms:${accountId}`);
    return map || state?.accounts.find(item => item.id === accountId)?.rooms || [];
  }
  function selectedAccounts() {
    const list = state?.accounts || [];
    return list.filter(item => roomAccounts.has(item.id) && (roomPlatformFilter === 'all' || roomPlatformFilter === 'douyin_ecom'));
  }
  function allVisibleRooms() {
    const { start, end } = effectiveRange();
    return selectedAccounts().flatMap(item => allStoredRooms(item.id).map(entry => ({...entry, accountId:item.id, accountName:item.name || item.label})))
      .filter(item => {
        const day = dateKey(item.startedAt);
        if (day && (day < start || day > end)) return false;
        if (!day && start !== (state?.historyBounds?.earliest || start)) return false;
        return !(omitLiveRooms && item.state === 'live');
      }).sort((a,b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  }
  function metricFrom(data, key) {
    return data?.metrics?.find(item => item.key === key) || null;
  }
  function historicalMetricKey(key) {
    return ({ pay_amt:'t7payin8d_predstl_ord_amt', pay_combo_cnt:'t7payin8d_predstl_ord_cnt' })[key] || key;
  }
  function formatRoomMetric(data, key) {
    const workspaceMetric = data?.metrics && !Array.isArray(data.metrics) ? data.metrics[key] : null;
    const refundUnit = ({refund_cnt:'number', real_refund_amt:'price'})[key];
    const candidate = metricFrom(data?.historyReport, historicalMetricKey(key));
    const reportMetric = refundUnit && (candidate?.category !== '售后' || candidate?.rawUnit !== refundUnit) ? null : candidate;
    const preferHistory = data?.historyReport && data.state !== 'live';
    const showMetric = item => `${esc(item.display ?? item.value)}${item.unit ? ` ${esc(item.unit)}` : ''}<small class="rpa-metric-source">${esc(item.source || '罗盘')} · ${esc(date(item.retrievedAt || (item === reportMetric ? data.historyReport?.retrievedAt : null)))}</small>${exactValues ? `<small class="rpa-raw-value">接口值 ${esc(String(item.value))} ${esc(item.rawUnit||'')}</small>` : ''}`;
    if (preferHistory && reportMetric?.value != null) return showMetric(reportMetric);
    if (workspaceMetric?.value != null) return showMetric(workspaceMetric);
    if (reportMetric?.value != null) return showMetric(reportMetric);
    const latestMetric = refundUnit ? null : metricFrom(data?.latest, key);
    if (latestMetric && latestMetric.value != null) return `${esc(latestMetric.display)}${latestMetric.unit ? ` ${esc(latestMetric.unit)}` : ''}${exactValues ? `<small class="rpa-raw-value">接口值 ${esc(String(latestMetric.value))} ${esc(latestMetric.unit||'')}</small>` : ''}`;
    return '<span class="rpa-missing">未采集</span>';
  }
  function roomMetricValue(data, key) {
    const workspaceMetric = data?.metrics && !Array.isArray(data.metrics) ? data.metrics[key] : null;
    const historical = metricFrom(data?.historyReport, historicalMetricKey(key));
    const refundUnit = ({refund_cnt:'number', real_refund_amt:'price'})[key];
    const validHistorical = refundUnit && (historical?.category !== '售后' || historical?.rawUnit !== refundUnit) ? null : historical;
    if (validHistorical?.value != null && data?.state !== 'live') return { value: validHistorical.value, display: validHistorical.display, unit: validHistorical.unit, source:'罗盘历史详情', rawUnit:validHistorical.rawUnit, retrievedAt:data.historyReport.retrievedAt };
    if (workspaceMetric?.value != null) return workspaceMetric;
    if (validHistorical?.value != null) return { value: validHistorical.value, display: validHistorical.display, unit: validHistorical.unit, source:'罗盘历史详情', rawUnit:validHistorical.rawUnit, retrievedAt:data.historyReport.retrievedAt };
    const live = refundUnit ? null : metricFrom(data?.latest, key);
    if (live?.value != null) return { value:live.value, display:live.display, unit:live.unit, source:'罗盘实时采样' };
    return null;
  }
  async function loadAccountSummary(accountId) {
    const range = effectiveRange(), key = `${accountId}:${range.start}:${range.end}`;
    if (!accountId || accountSummaries.has(key) || summaryLoads.has(key)) return;
    summaryLoads.add(key);
    try {
      const result = await apiRequest(`/api/rpa/history-summary?account=${encodeURIComponent(accountId)}&startDate=${encodeURIComponent(range.start)}&endDate=${encodeURIComponent(range.end)}`);
      accountSummaries.set(key, result);
      if (selected === accountId && $('rpaWorkspaceView')) renderWorkspaceView();
    } catch { accountSummaries.set(key, null); }
    finally { summaryLoads.delete(key); }
  }
  function currentRoomWorkspaceKey() {
    const range = effectiveRange();
    return `${selectedAccounts().map(item => item.id).join(',')}:${range.start}:${range.end}:${omitLiveRooms ? 1 : 0}:${roomSort}:${roomSortDirection}:${roomPageView}`;
  }
  async function loadRoomWorkspace() {
    const selected = selectedAccounts(), range = effectiveRange();
    if (!selected.length) { roomWorkspaceData = null; roomWorkspaceKey = currentRoomWorkspaceKey(); return; }
    const key = currentRoomWorkspaceKey();
    if (roomWorkspaceKey === key || roomWorkspaceLoadingKey === key) return;
    roomWorkspaceLoadingKey = key; roomWorkspaceError = '';
    const params = new URLSearchParams({ accounts: selected.map(item => item.id).join(','),
      startDate: range.start, endDate: range.end, omitLive: omitLiveRooms ? '1' : '0',
      sortBy: roomSort, sortDirection: roomSortDirection,
      offset: String(roomPageView * VIEW_PAGE_SIZE), limit: String(VIEW_PAGE_SIZE) });
    try {
      const data = await apiRequest(`/api/rpa/room-workspace?${params.toString()}`);
      if (key === currentRoomWorkspaceKey()) { roomWorkspaceData = data; roomWorkspaceKey = key; }
    } catch (error) {
      if (key === currentRoomWorkspaceKey()) { roomWorkspaceError = error.message; roomWorkspaceKey = key; roomWorkspaceData = null; }
    } finally {
      if (roomWorkspaceLoadingKey === key) roomWorkspaceLoadingKey = '';
      if (workspaceView === 'rooms' && key === currentRoomWorkspaceKey()) renderWorkspaceView();
    }
  }
  async function loadAllRoomsForAccount(accountId) {
    const key = `rooms:${accountId}`;
    if (roomDetails.has(key) || roomDetailLoads.has(key)) return;
    roomDetailLoads.add(key);
    const rooms = [];
    try {
      let offset = 0, hasMore = true;
      while (hasMore) {
        const page = await apiRequest(`/api/rpa/rooms?account=${encodeURIComponent(accountId)}&offset=${offset}&limit=100`);
        rooms.push(...(page.rooms || []));
        hasMore = page.hasMore === true;
        offset += page.rooms?.length || 0;
        if (!page.rooms?.length || offset >= 10000) break;
      }
      roomDetails.set(key, rooms);
    } catch { roomDetails.set(key, rooms.length ? rooms : (state?.accounts.find(item => item.id === accountId)?.rooms || [])); }
    finally { roomDetailLoads.delete(key); if (workspaceView === 'rooms') renderWorkspaceView(); }
  }
  async function loadRoomDetails(accountId, roomId) {
    const key = `detail:${accountId}:${roomId}`;
    if (roomDetails.has(key) || roomDetailLoads.has(key)) return roomDetails.get(key);
    roomDetailLoads.add(key);
    try {
      const data = await apiRequest(`/api/rpa/session?account=${encodeURIComponent(accountId)}&room=${encodeURIComponent(roomId)}`);
      roomDetails.set(key, data);
      return data;
    } catch (error) { toast(error.message); return null; }
    finally { roomDetailLoads.delete(key); if (workspaceView === 'rooms') renderWorkspaceView(); }
  }
  function summaryRoomRow(item, columns) {
    const data = accountSummaries.get(`${item.id}:${effectiveRange().start}:${effectiveRange().end}`);
    const metrics = Object.fromEntries((data?.metrics || []).map(metric => [metric.key,metric]));
    const metricCell = key => {
      const metric = metrics[historicalMetricKey(key)];
      if (!metric || metric.display === '—') return '<td><span class="rpa-missing">未采集</span></td>';
      return `<td>${esc(metric.display)}${metric.unit ? ` ${esc(metric.unit)}` : ''}<small class="rpa-coverage">覆盖 ${metric.coveredRooms}/${data.selectedRooms} 场</small></td>`;
    };
    return `<tr><td class="rpa-room-title-cell"><strong>${esc(item.name||item.label)}</strong><small>账号汇总 · ${data?.selectedRooms ?? '未采集'} 场</small></td><td>${esc(item.name || '身份未核验')}</td><td>${esc(effectiveRange().start)} 至 ${esc(effectiveRange().end)}</td>${columns.map(([key])=>metricCell(key)).join('')}<td>逐场查看</td><td>逐场查看</td><td>逐场查看</td><td>${data?`报表覆盖 ${data.reportedRooms}/${data.selectedRooms}`:'汇总读取中'}</td><td><button type="button" class="btn small" data-open-account="${esc(item.id)}">账号详情</button></td></tr>`;
  }
  function changeRange(start, end) {
    const bounds = state?.historyBounds || {};
    if (!start || !end || start > end) { toast('请选择有效日期范围'); return false; }
    if ((bounds.earliest && start < bounds.earliest) || (bounds.latest && end > bounds.latest)) {
      toast(`罗盘历史范围为 ${bounds.earliest} 至 ${bounds.latest}`); return false;
    }
    rangeStart = start; rangeEnd = end; rangePreset = 'custom';
    return true;
  }
  async function importRoomDirectories() {
    const selected = selectedAccounts(), range = effectiveRange();
    const eligible = selected.filter(item => item.uid);
    if (!eligible.length) { toast('所选账号尚未完成罗盘身份核验'); return; }
    if (!window.confirm(`将按 ${range.start} 至 ${range.end} 逐个账号读取罗盘历史场次目录，继续吗？`)) return;
    roomViewBusy = true; renderWorkspaceView();
    for (const item of eligible) {
      try {
        const history = item.history;
        let reset = !history?.uid || history.uid !== item.uid || history.startDate !== range.start || history.endDate !== range.end || history.complete;
        let progress = history;
        for (let page = 0; page < 50 && !progress?.complete; page++) {
          progress = await apiRequest(`/api/rpa/accounts/${encodeURIComponent(item.id)}/history`, {
            method:'POST', body:JSON.stringify({startDate:range.start,endDate:range.end,reset}),
          });
          reset = false;
          await refresh();
          if (progress.error || !progress.nextPage) break;
          if (!progress.complete) await new Promise(resolve => setTimeout(resolve, 800));
        }
      } catch (error) { toast(`${item.name||item.label}：${error.message}`); }
    }
    roomViewBusy = false; roomWorkspaceData = null; roomWorkspaceKey = ''; await refresh();
  }
  async function batchSyncRooms() {
    const eligible = selectedAccounts().filter(item => item.uid);
    if (!eligible.length) { toast('请先选择已核验的罗盘账号'); return; }
    const range = effectiveRange();
    if (!window.confirm(`将对 ${eligible.length} 个账号启动 ${range.start} 至 ${range.end} 的历史报表批量读取。只处理本机已保存且已结束的场次，继续吗？`)) return;
    roomViewBusy = true; renderWorkspaceView();
    for (const item of eligible) {
      try {
        await apiRequest(`/api/rpa/accounts/${encodeURIComponent(item.id)}/history-batch-start`, {method:'POST',body:JSON.stringify({startDate:range.start,endDate:range.end})});
      } catch (error) { toast(`${item.name||item.label}：${error.message}`); }
    }
    roomViewBusy = false; toast('批量历史同步已提交；进度在“罗盘连接与采集”中查看'); await refresh();
  }
  async function exportRoomRows() {
    const selected = selectedAccounts(), range = effectiveRange();
    if (!selected.length) { toast('请选择至少一个罗盘账号'); return; }
    const rows = [];
    let offset = 0, hasMore = true;
    try {
      while (hasMore) {
        const params = new URLSearchParams({ accounts:selected.map(item=>item.id).join(','),
          startDate:range.start, endDate:range.end, omitLive:omitLiveRooms?'1':'0', offset:String(offset), limit:'100' });
        params.set('sortBy', roomSort); params.set('sortDirection', roomSortDirection);
        const page = await apiRequest(`/api/rpa/room-workspace?${params.toString()}`);
        rows.push(...(page.rooms || []));
        offset += page.rooms?.length || 0;
        hasMore = page.hasMore === true;
        if ((hasMore && !page.rooms?.length) || rows.length > 100000) throw new Error('导出场次超过本机导出上限');
      }
    } catch (error) { toast(`导出失败：${error.message}`); return; }
    const columns = customMetrics.map(key=>ROOM_METRICS.find(metric=>metric[0]===key)).filter(Boolean);
    const header = ['直播间','账号','场次 ID','状态','开播时间','时长',...columns.map(([,label])=>label),'字段来源'];
    const output = rows.map(item => {
      const values = columns.map(([key])=>roomMetricValue(item,key)?.display ?? '');
      const duration = item.startedAt && item.endedAt ? `${Math.max(0,Math.round((Date.parse(item.endedAt)-Date.parse(item.startedAt))/60000))} 分钟` : '';
      const sources = columns.map(([key])=>roomMetricValue(item,key)?.source || '未采集').join('; ');
      return [item.title,item.accountName,item.id,roomState(item),item.startedAt||'',duration,...values,sources];
    });
    downloadCsv('我的直播间.csv',[header,...output]); toast(`${rows.length} 场目录已导出；未采集字段保持为空`);
  }
  function chooseCustomMetrics() {
    openModal('自定义指标', `<div class="rpa-metric-choices">${ROOM_METRICS.map(([key,label,unit])=>`<label><input type="checkbox" name="rpaCustomMetric" value="${key}" ${customMetrics.includes(key)?'checked':''}><span>${esc(label)}${unit?` · ${esc(unit)}`:''}</span></label>`).join('')}</div><p class="rpa-note">消耗对账在官方字段核验前显示“未采集”。</p>`, '<button class="btn" id="rpaMetricCancel">取消</button><button class="btn primary" id="rpaMetricSave">应用</button>');
    $('rpaMetricCancel').onclick = closeModal;
    $('rpaMetricSave').onclick = () => {
      const choices = [...document.querySelectorAll('input[name="rpaCustomMetric"]:checked')].map(input=>input.value);
      customMetrics = choices.length ? choices : ['pay_amt']; closeModal(); renderWorkspaceView();
    };
  }
  function ensureWorkspaceShell() {
    if ($('rpaWorkspaceView')) return;
    $('rpaWorkspace').innerHTML = `<div class="rpa-workspace-shell"><div id="rpaWorkspaceView"></div></div>`;
    renderedAccount = '';
  }
  function renderWorkspaceView() {
    ensureWorkspaceShell();
    const host = $('rpaWorkspaceView');
    if (!$('rpaLegacyHost')) host.innerHTML = '<div id="rpaLegacyHost"></div>';
    renderLegacy();
  }
  function qianchuanSampleMessage(status, reason) {
    const failures = {
      account_unconfigured:'已保存的千川户配置无法读取或没有明确的连接映射。',
      account_mismatch:'千川页面与已保存目标户不匹配，已停止采集。',
      forbidden:'已保存的千川户不可见或无权查看该场次。',
      needs_login:'千川登录会话已失效或尚未打开。',
      challenge:'千川需要扫码、验证码或平台验证，已停止采集。',
      room_mismatch:'千川页面未核验为目标场次，已停止采集。',
      scope_unknown:'千川页面未提供可核验的同场累计消耗口径。',
    };
    const outcomes = {
      derived:'已按实际采样窗口计算差值。', baseline:'已保存基线，尚无差值。',
      recovery:'采样已恢复，本次重新建立基线。', not_due:'尚未到下一次采样时间。',
      too_soon:'本次与基线间隔过短，未计算差值。', gap:'采样间隔过长，已重新建立基线。',
      day_boundary:'采样跨北京时间日期，已重新建立基线。', rollback:'累计值回退，已重新建立基线。',
      scope_changed:'累计口径已改变，已重新建立基线。', version_changed:'直播状态已改变，未计算差值。',
      post_live:'本次为播后读数，未计算差值。', unknown_version:'直播状态未核验，未计算差值。',
    };
    if (status === 'read_failed') return Object.hasOwn(failures, reason) ? failures[reason] : '千川累计快照读取失败。';
    return Object.hasOwn(outcomes, status) ? outcomes[status] : '';
  }
  function renderCoverage() {
    const hasTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
    const write = (source, status, time, reason) => {
      $(`rpaCoverage${source}Status`).textContent = status;
      $(`rpaCoverage${source}Time`).textContent = hasTime(time)
        ? new Date(time).toLocaleString('zh-CN', {dateStyle:'medium', timeStyle:'medium'}) : '尚无记录';
      $(`rpaCoverage${source}Reason`).textContent = reason;
    };
    const a = coverageUnavailable ? null : account();
    const collected = hasTime(a?.lastSync);
    const blocked = {
      needs_login: '罗盘尚未登录或会话已失效，需核验达人。',
      account_changed: '罗盘达人与指定直播号不一致，或尚未指定直播号。',
      loading: '罗盘页面尚未就绪。',
      network: '罗盘网络请求失败。',
      non_json: '罗盘接口未返回有效数据。',
      forbidden: '当前罗盘账号没有数据权限。',
      identity_unknown: '暂无法核验罗盘达人。',
      rate_limited: '罗盘请求受限，正在等待重试。',
      error: '罗盘最近一次采集失败。',
    };
    let compassStatus = collected ? '曾采集 · 当前不可采集' : '未接通 · 不可采集';
    let compassReason = coverageUnavailable ? '读取本机罗盘采集状态失败。' : '尚未添加罗盘账号。';
    if (a) {
      if (blocked[a.state]) compassReason = blocked[a.state];
      else if (!verified(a) || a.observedUidMatchesStored !== true) compassReason = '所选罗盘账号尚未核验达人。';
      else if (!state.targetName || a.observedName !== state.targetName) compassReason = blocked.account_changed;
      else if (!a.enabled) {
        compassStatus = collected ? '曾采集 · 自动采集已暂停' : '未接通 · 自动采集已暂停';
        compassReason = '所选罗盘账号已核验，自动同步已暂停。';
      } else if (!collected) compassReason = '罗盘账号已核验，尚无成功采集记录。';
      else if (a.state === 'partial') {
        compassStatus = '已接通 · 部分可采集';
        compassReason = '部分罗盘数据接口失败。';
      } else if (a.state === 'ready') {
        compassStatus = '已接通 · 可采集';
        compassReason = '罗盘已有成功读取记录；没有直播场次时只确认目录，不代表逐场指标已覆盖。';
      } else compassReason = '当前采集状态未确认。';
    }
    write('Compass', compassStatus, a?.lastSync, compassReason);

    const hourly = coverageUnavailable ? null : state?.qianchuanHourlyCoverage;
    const cumulative = a ? state?.qianchuanCumulativeCoverage?.[a.id] : null;
    const last = hourly?.lastCollectedAt;
    const failed = hasTime(hourly?.lastFailedAt) && (!hasTime(last) || Date.parse(hourly.lastFailedAt) > Date.parse(last));
    const sampleFailed = cumulative?.latestStatus === 'read_failed';
    const sampledAt = cumulative?.lastSuccessfulSampleAt || (sampleFailed ? cumulative?.lastCollectedAt : cumulative?.lastSampledAt);
    const sampled = hasTime(sampledAt);
    const delta = hasTime(cumulative?.lastCollectedAt);
    let qStatus = hasTime(last) ? '曾采集 · 当前可采集未确认' : '未接通 · 可采集未确认';
    let qReason;
    if (!hourly) qReason = coverageUnavailable ? '读取本机千川分时采集状态失败。' : '本机未提供官方分时采集状态。';
    else if (failed) qReason = '最近记录未取得千川官方分时数据：接口失败或未返回有效小时记录。';
    else if (hasTime(last)) qReason = '本机有官方分时记录；无法据此确认当前户或全部时段已覆盖。';
    else qReason = '尚未取得千川官方分时记录。';
    if (cumulative) {
      if (sampleFailed) qStatus = sampled ? '累计快照 · 最近采样失败' : '累计快照 · 采样失败';
      else if (delta) qStatus = '已有累计快照差值';
      else if (sampled) qStatus = '累计快照已采集 · 尚无差值';
      const summary = qianchuanSampleMessage(cumulative.latestStatus, cumulative.latestReason) ||
        (delta ? '已有累计快照差值。' : sampled ? '尚未形成差值。' : '尚无成功的累计快照采样。');
      qReason = `${summary} ${qReason}`;
    }
    if (qianchuanCheckUnavailable) qReason += '官网会话状态读取失败。';
    else if (qianchuanState === 'logged_in') qReason += '官网登录仅确认会话。';
    else if (qianchuanState === 'needs_login') qReason += '官网未登录或会话已失效。';
    write('Qianchuan', qStatus, sampled ? sampledAt : last, qReason);
  }
  function render() {
    ensureWorkspaceShell();
    if (state.accounts.length && !account()) selected = state.accounts[0].id;
    renderCoverage();
    renderProviderStatus();
    renderIdentity();
    if (!state.accounts.length) {
      $('rpaWorkspaceView').innerHTML = '<div class="rpa-empty-state">尚无罗盘连接。请在上方数据源登录区添加账号。</div>';
      renderedAccount = '';
      return;
    }
    if (state.accounts.length) localStorage.setItem('rpaAccount', selected);
    renderWorkspaceView();
  }
  function renderProviderStatus() {
    const a = account();
    const compass = $('rpaCompassStatus');
    compass.textContent = compassSummary(a);
    compass.className = `rpa-provider-state ${verified(a) && !uncertain(a) && a.enabled ? 'ready' : 'pending'}`;
    $('rpaCompassSession').textContent = sessionStatus(a);
    $('rpaCompassIdentity').textContent = identityStatus(a);
    $('rpaCompassSync').textContent = a?.enabled ? '已开启' : '已暂停';
    $('rpaCompassLastCheck').textContent = a?.verifiedAt ? date(a.verifiedAt) : '尚无记录';
    $('rpaSwitchImpact').hidden = !a?.enabled;
    document.querySelectorAll('#rpaProviders [data-rpa-action="open"], #rpaProviders [data-rpa-action="login"], #rpaProviders [data-rpa-action="verify"]')
      .forEach(button => { button.disabled = !a || actionBusy; });
  }
  function renderIdentity() {
    const host = $('rpaIdentity');
    if (!host) return;
    if (!host.querySelector('[data-rpa-target-form]')) host.innerHTML = `<div class="rpa-identity-head"><strong>当前直播号校正</strong><span data-rpa-identity-status role="status"></span></div><div class="rpa-identity-grid"><div><span>当前直播号</span><strong data-rpa-target-name></strong></div><div><span>当前千川户</span><strong data-rpa-qianchuan-name></strong></div><div><span>当前罗盘实际登录的达人</span><strong data-rpa-observed-name></strong></div></div><p data-rpa-identity-message></p><form data-rpa-target-form class="rpa-target-form"><label>指定当前直播号<input name="name" type="text" maxlength="80" autocomplete="off" required></label><button type="submit" class="btn small">保存直播号</button></form><div class="rpa-identity-actions"><button type="button" class="btn small" data-rpa-action="confirm-target" data-rpa-confirm-target hidden>将核验达人设为当前直播号</button></div>`;
    const a = account(), target = state.targetName || '';
    const recentlyVerified = !!a?.verifiedAt && Date.now() >= Date.parse(a.verifiedAt) && Date.now() - Date.parse(a.verifiedAt) <= 5 * 60 * 1000;
    const observed = recentlyVerified ? a.observedName || '' : '';
    const match = !!target && !!observed && target === observed && a.observedUidMatchesStored !== false && a.state !== 'account_changed';
    const mismatch = !!target && !!observed && !match;
    host.classList.toggle('mismatch', mismatch);
    host.querySelector('[data-rpa-target-name]').textContent = target || '尚未指定';
    host.querySelector('[data-rpa-qianchuan-name]').textContent = qianchuanAccount?.name || '尚未指定';
    host.querySelector('[data-rpa-observed-name]').textContent = observed || '尚未现场核验';
    host.querySelector('[data-rpa-identity-status]').textContent = match ? uncertain(a) ? '上次身份一致，会话待确认' : (a.enabled ? '身份一致，同步已开启' : '身份一致，同步已暂停') : mismatch ? '身份不一致，自动同步禁止' : '等待校正';
    const oldName = (a?.observedName || a?.name) && !observed ? `上次保存的达人名称是「${a.observedName || a.name}」，不能代替现场核验。` : '';
    host.querySelector('[data-rpa-identity-message]').textContent = mismatch ? a.observedUidMatchesStored === false ? '罗盘窗口已切换达人，请新建连接并重新核验。' : `罗盘登录的是「${observed}」，但当前直播号是「${target}」。请在罗盘窗口切换达人后重新核验。` : match ? `${uncertain(a) ? '上次核验' : '已核验'}「${observed}」与当前直播号一致。${a.enabled ? '自动同步已开启。' : '自动同步已暂停，可通过开启同步恢复。'}${qianchuanAccount?.name ? `请确认千川户「${qianchuanAccount.name}」属于同一条线。` : '千川当前户尚未指定，请先核对。'}` : !target ? `请先指定当前直播号。${oldName}` : `请打开罗盘窗口并核验当前登录达人。${oldName}`;
    const field = host.querySelector('[data-rpa-target-form] input');
    if (document.activeElement !== field) field.value = target;
    host.querySelector('[data-rpa-confirm-target]').hidden = !observed || match;
    host.querySelector('[data-rpa-confirm-target]').disabled = !a || !a.verifiedAt || a.observedUidMatchesStored === false || Date.now() - Date.parse(a.verifiedAt) > 5 * 60 * 1000;
  }
  function renderLegacy() {
    if (!state?.accounts.length) return;
    if (!account()) selected = state.accounts[0].id;
    const a = account();
    if (renderedAccount !== selected || !$('rpaAccountList')) {
      const bounds = state.historyBounds || { earliest: '', latest: '' };
      const startDate = a.history?.startDate || bounds.earliest, endDate = a.history?.endDate || bounds.latest;
      $('rpaLegacyHost').innerHTML = `<div class="rpa-layout"><aside class="panel"><div class="panel-head"><div class="panel-title">本机罗盘账号</div><span class="panel-subtitle">本机保存</span></div><div id="rpaAccountList"></div></aside><div class="rpa-main"><section class="panel"><div class="rpa-toolbar"><button class="btn primary" data-rpa-action="sync" id="rpaSync">立即同步</button><button class="btn" data-rpa-action="monitor" id="rpaToggle">暂停同步</button><label for="rpaInterval">同步间隔</label><select id="rpaInterval" aria-label="同步间隔" disabled><option value="3600">1 小时</option></select></div><div id="rpaAccountError"></div><div class="rpa-meta" id="rpaMeta"></div></section><section class="panel"><div class="panel-head"><div><div class="panel-title">历史场次目录</div><div class="panel-subtitle">罗盘近 90 天 · 每次读取 10 场</div></div><button class="btn small" data-rpa-action="history" id="rpaHistory">导入历史场次</button></div><div class="panel-body"><div class="rpa-history-dates"><label for="rpaHistoryStart">开始日期<input id="rpaHistoryStart" type="date" min="${esc(bounds.earliest)}" max="${esc(bounds.latest)}" value="${esc(startDate)}"></label><label for="rpaHistoryEnd">结束日期<input id="rpaHistoryEnd" type="date" min="${esc(bounds.earliest)}" max="${esc(endDate)}" value="${esc(endDate)}"></label></div><div class="rpa-note" id="rpaHistoryStatus"></div><p class="rpa-note">此处只导入场次目录。选择已结束场次后，可单独读取历史指标；历史报表写入飞书由下方独立开关控制。</p></div></section><section class="panel"><div class="panel-head"><div class="panel-title">直播场次</div><div class="panel-subtitle">今日发现与本机历史记录</div></div><button class="btn small" data-rpa-action="export" id="rpaExport" disabled>导出本场数据</button></div><div class="panel-body"><label for="rpaRoom" class="sr-only" style="position:absolute;width:1px;height:1px;overflow:hidden">选择直播场次</label><select id="rpaRoom" class="rpa-room-picker"></select><div class="review-link-page"><button class="btn small" id="rpaRoomsPrev" type="button">上一页</button><span class="rpa-note" id="rpaRoomsPage"></span><button class="btn small" id="rpaRoomsNext" type="button">下一页</button></div><div id="rpaDetail"></div></div></section><section class="panel"><div class="panel-head"><div class="panel-title">同步记录</div><div class="panel-subtitle">最近 30 条</div></div><div class="rpa-events" id="rpaEvents"></div></section></div></div>`;
      $('rpaExport').remove();
      $('rpaHistoryStart').value = startDate;
      $('rpaHistoryStatus').closest('section').insertAdjacentHTML('afterend', `<section class="panel"><div class="panel-head"><div><div class="panel-title">历史报表批量回填</div><div class="panel-subtitle">已保存的结束场次</div></div><div class="rpa-batch-actions"><button class="btn small" id="rpaBatchStart" data-rpa-action="history-batch-start" type="button">开始回填</button><button class="btn small" id="rpaBatchPause" data-rpa-action="history-batch-pause" type="button" hidden>暂停</button></div></div><div class="panel-body"><div class="rpa-note" id="rpaBatchStatus"></div></div></section>`);
      $('rpaBatchStatus').closest('section').insertAdjacentHTML('afterend', '<section class="panel"><div class="panel-head"><div class="panel-title">采集健康与准确性校验</div></div><div class="panel-body"><div id="rpaCollectionHealth" role="status"></div><div id="rpaAccuracyStatus"></div><p class="rpa-note">异常 CPM 根因未明，本轮不以降展示代替修复。真实评论源尚未接通。</p></div></section>');
      renderedAccount = selected; currentDetail = null;
      $('rpaRoom').addEventListener('change', () => { room = $('rpaRoom').value; loadDetail(); });
      $('rpaRoomsPrev').addEventListener('click', () => { if (roomPage > 0) { roomPage--; loadRooms(); } });
      $('rpaRoomsNext').addEventListener('click', () => { if (roomList?.hasMore) { roomPage++; loadRooms(); } });
      $('rpaHistoryStart').addEventListener('change', render);
      $('rpaHistoryEnd').addEventListener('change', render);
    }
    $('rpaAccountList').innerHTML = state.accounts.map(item => `<div class="rpa-account-row"><button class="rpa-account ${item.id === selected ? 'selected' : ''}" data-rpa-account="${esc(item.id)}"><strong>${esc(item.name || item.label)}</strong>${chip(item)}<small>${item.observedName ? '已现场核验' : '等待现场核验'}<br>最近同步 ${date(item.lastSync)}</small></button><button type="button" class="btn small rpa-remove-account" data-rpa-remove="${esc(item.id)}" aria-label="移除 ${esc(item.name || item.label)}">移除</button></div>`).join('');
    const limitedUntil = retryAfter(a);
    const identityMatches = !!state.targetName && a.observedName === state.targetName && a.observedUidMatchesStored !== false && a.state !== 'account_changed' && !!a.verifiedAt &&
      Date.now() >= Date.parse(a.verifiedAt) && Date.now() - Date.parse(a.verifiedAt) <= 5 * 60 * 1000;
    $('rpaSync').disabled = !identityMatches || a.busy || a.historyBusy || actionBusy || !!limitedUntil;
    $('rpaSync').textContent = a.busy ? '正在同步…' : '立即同步';
    $('rpaToggle').textContent = a.enabled ? '暂停同步' : '开启同步';
    $('rpaToggle').disabled = !a.enabled && !identityMatches || actionBusy;
    $('rpaInterval').value = String(a.interval || 3600);
    $('rpaAccountError').innerHTML = a.error ? `<div class="rpa-account-error">${esc(a.error)}</div>` : '';
    $('rpaMeta').innerHTML = `<span>官网会话 ${sessionStatus(a)}</span><span>身份核验 ${identityStatus(a)}</span><span>${a.enabled ? '自动同步已开启' : '自动同步已暂停'}</span><span>最近检查 ${date(a.lastCheck)}</span><span>最近成功同步 ${date(a.lastSync)}</span>${limitedUntil ? `<span>请求受限，可重试时间 ${date(limitedUntil)}</span>` : ''}`;
    const history = a.history;
    const selectedStart = $('rpaHistoryStart').value, selectedEnd = $('rpaHistoryEnd').value;
    const rangeChanged = !history?.uid || history.uid !== a.uid ||
      history.startDate !== selectedStart || history.endDate !== selectedEnd;
    $('rpaHistoryStart').disabled = a.historyBusy || actionBusy;
    $('rpaHistoryEnd').disabled = a.historyBusy || actionBusy;
    $('rpaHistory').disabled = !a.uid || a.busy || a.historyBusy || actionBusy || !!limitedUntil ||
      !selectedStart || !selectedEnd || selectedStart > selectedEnd;
    $('rpaHistory').textContent = a.historyBusy ? '正在读取…' : rangeChanged || history?.complete ? '按日期重新读取' : history?.nextPage > 1 ? '读取下一页' : '导入所选日期';
    $('rpaHistoryStatus').textContent = selectedStart > selectedEnd ? '开始日期不能晚于结束日期。' : history ?
      `${history.startDate || '旧版范围'} 至 ${history.endDate || '旧版范围'}：已查看 ${history.scanned} 场，范围内新增 ${history.imported} 场${history.total == null ? '' : `，罗盘共 ${history.total} 场`}。${history.outsideRange ? `${history.outsideRange} 场在范围外；` : ''}${history.unknownDates ? `${history.unknownDates} 场日期无法判定；` : ''}${history.complete ? history.truncated ? '已达到 500 场上限，结果可能不完整。' : '目录读取完成。' : `下一页：${history.nextPage}。`}${history.error ? `最近错误：${history.error}` : ''}` : a.uid ? '尚未读取历史场次。' : '完成账号身份核验后可读取。';
    const batch = a.historyBatch;
    const batchRunning = batch?.status === 'running';
    const batchResume = batch?.uid === a.uid && batch.startDate === selectedStart &&
      batch.endDate === selectedEnd && ['paused', 'error', 'rate_limited'].includes(batch.status);
    $('rpaBatchStart').dataset.rpaAction = batchResume ? 'history-batch-resume' : 'history-batch-start';
    $('rpaBatchStart').textContent = batchResume ? '继续回填' : batchRunning ? '正在回填…' : '回填所选日期';
    $('rpaBatchStart').disabled = !a.uid || a.busy || a.historyBusy || actionBusy || !!limitedUntil ||
      !selectedStart || !selectedEnd || selectedStart > selectedEnd ||
      (batchResume && batch.retryAfter && Date.now() < Date.parse(batch.retryAfter));
    $('rpaBatchPause').hidden = !batchRunning;
    $('rpaBatchPause').disabled = actionBusy;
    $('rpaBatchStatus').textContent = batch ?
      `${batch.startDate} 至 ${batch.endDate}：已处理 ${batch.nextIndex}/${batch.roomIds.length} 场，成功 ${batch.succeeded} 场，部分 ${batch.partial} 场，失败 ${batch.failed} 场，跳过已有完整报表 ${batch.skippedExisting + batch.skippedOnResume} 场。${batch.status === 'running' ? '正在后台读取。' : batch.status === 'completed' ? '本轮完成。' : '已暂停。'}${batch.retryAfter ? `可重试时间：${date(batch.retryAfter)}。` : ''}${batch.error ? `原因：${batch.error}` : ''}` : '尚未开始批量回填。只读取已保存在本机且已结束的场次。';
    const collection = a.busy || a.historyBusy ? '正在采集' : a.error ? '采集异常' :
      a.lastSync ? '上次采集成功，当前状态需按最近检查判断' : '尚无成功采集记录';
    $('rpaCollectionHealth').textContent = `采集健康：${collection} · 最近检查 ${date(a.lastCheck)} · 最近成功 ${date(a.lastSync)}`;
    $('rpaAccuracyStatus').textContent = `准确性校验：${identityMatches && verified(a) && !uncertain(a) ? '身份已现场核验' : '待现场核验'} · 指标来源与同场对账尚未完成`;
    const visibleRooms = roomList?.account?.id === selected ? roomList.rooms : a.rooms.slice(0, 50);
    if (!visibleRooms.some(r => r.id === room)) room = visibleRooms[0]?.id || '';
    const options = visibleRooms.map(r => `<option value="${esc(r.id)}">${esc(r.title)} · ${roomState(r)} · ${esc(r.id)}</option>`).join('') || '<option value="">暂无场次</option>';
    if ($('rpaRoom').innerHTML !== options && document.activeElement !== $('rpaRoom')) $('rpaRoom').innerHTML = options;
    $('rpaRoom').value = room;
    $('rpaRoomsPrev').disabled = roomPage === 0;
    $('rpaRoomsNext').disabled = !roomList?.hasMore;
    $('rpaRoomsPage').textContent = roomList ? `第 ${roomPage + 1} 页 · 共 ${roomList.total} 场` : '最近场次';
    const events = state.events.filter(e => e.account === selected);
    $('rpaEvents').innerHTML = events.map(e => `<div class="rpa-event"><time>${date(e.time)}</time><span>${esc(e.message)}</span></div>`).join('') || '<div class="rpa-login-hint">完成连接后，同步结果会记录在这里。</div>';
    if (!room) {
      const title = a.uid ? '今日暂无可展示的直播场次' : '完成罗盘登录，即可开始采集';
      $('rpaDetail').innerHTML = `<div class="rpa-login-hint"><strong>${title}</strong>${uncertain(a) ? `${esc(a.error || '罗盘状态暂无法确认，请稍后重试。')}自动同步${a.enabled ? '仍已开启' : '已暂停'}。` : verified(a) && !a.enabled ? '已登录、同步已暂停。需要继续采集时点击“开启同步”。' : a.state === 'needs_login' ? '罗盘会话需要登录。请打开官网窗口，登录后检查当前达人。' : a.uid ? '采集器会按设定间隔检查新场次。账号需要拥有对应直播数据的查看权限。' : '点击“打开罗盘官网”，在弹出的浏览器窗口完成登录，再检查当前达人。'}<br>采集期间请保留罗盘窗口；关闭窗口会暂停自动同步。</div>`;
    }
  }

  function renderCollectionDetail(data) {
    const latest = data.latest;
    const report = data.historyReport;
    const endpoints = Object.values(latest?.endpoints || {});
    const reportEndpoints = Object.values(report?.endpoints || {});
    const hourly = Array.isArray(data.hourly) ? data.hourly : [];
    const official = hourly.filter(item => item.grain === '官方小时');
    const boundaries = hourly.filter(item => item.grain === '边界快照');
    const differences = hourly.filter(item => item.source === '累计快照差值' && item.derivation === '累计快照差值');
    const sourceStatus = rows => rows.length ? `${rows.filter(item => item.status === '已读取').length}/${rows.length} 条已读取` : '尚无记录';
    const failed = endpoints.filter(item => !item.ok).length;
    const stale = latest && Date.now() - Date.parse(latest.time) > (account()?.interval || 3600) * 3000;
    const canReadHistory = data.room?.source === 'compass_history' || data.room?.state === 'ended' || !!report;
    const busy = account()?.historyBusy || actionBusy || !!retryAfter(account());
    $('rpaDetail').innerHTML = `<div class="rpa-collection-detail"><p>实时采集：${latest ? `${endpoints.length ? `${endpoints.length - failed}/${endpoints.length} 个接口成功` : '接口状态未返回'} · 采样 ${esc(date(latest.time))}${stale ? ' · 快照已过期' : ''}` : '尚无实时采样'}${failed ? ` · ${failed} 个接口失败` : ''}</p><p>历史报表读取：${report ? `${reportEndpoints.length ? `${reportEndpoints.filter(item => item.ok).length}/${reportEndpoints.length} 个接口成功` : '接口状态未返回'} · ${esc(date(report.retrievedAt))}` : '尚未读取'}</p><p>准确性校验：${failed || reportEndpoints.some(item => !item.ok) ? '部分来源失败，待核对' : '来源与同场指标仍待真实对账'}；缺失不作零值。</p><p>官方小时：${sourceStatus(official)} · 边界快照：${sourceStatus(boundaries)} · 累计快照差值：${sourceStatus(differences)}。</p><div class="button-row">${canReadHistory ? `<button class="btn small" data-rpa-action="history-report" type="button" ${busy ? 'disabled' : ''}>${report ? '重新读取历史报表' : '读取历史报表'}</button>` : ''}${data.room?.state === 'live' ? '<button type="button" class="btn small" data-rpa-hourly-refresh>采集千川累计快照</button>' : ''}</div></div>`;
  }
  async function loadDetail() {
    if (!room || !$('rpaDetail')) return;
    const version = ++detailVersion;
    try {
      const data = await apiRequest(`/api/rpa/session?account=${encodeURIComponent(selected)}&room=${encodeURIComponent(room)}`);
      if (version !== detailVersion) return;
      currentDetail = data;
      renderCollectionDetail(data);
    } catch (e) { if (version === detailVersion) $('rpaDetail').innerHTML = `<div class="rpa-error-box">${esc(e.message)}</div>`; }
  }
  async function loadRooms() {
    const id = selected, page = roomPage, version = ++roomListVersion;
    try {
      const data = await apiRequest(`/api/rpa/rooms?account=${encodeURIComponent(id)}&offset=${page * 50}&limit=50`);
      if (version !== roomListVersion || selected !== id || roomPage !== page) return;
      roomList = data;
      render();
      await loadDetail();
    } catch (error) { if (version === roomListVersion) status(error.message, true); }
  }
  function renderEgo(record, error = '') {
    const host = $('egoWorkspace');
    if (!host) return;
    const spendLabels = {pending_authorization:'等待授权', pending_verification:'待核验', verified:'已核验', unavailable:'暂不可读取'};
    const content = error ? `<p class="rpa-note" role="status">${esc(error)}</p>` : !record?.configured ? '<p class="rpa-note">尚未配置 Ego 后台接入。完成账号和数据权限核验后，这里会保存接入进度。</p>' : `
      <p class="rpa-note"><strong>核验账号：</strong>${esc(record.accountName)} · ${record.provider === 'qianchuan' ? '巨量千川' : '电商罗盘'}<br><strong>账号 ID：</strong>${esc(record.authorId)}<br><strong>最近核验：</strong>${esc(new Date(record.verifiedAt).toLocaleString('zh-CN', {hour12:false}))}</p>
      <p class="rpa-note"><strong>核验时正在直播：</strong>${Number.isInteger(record.liveRoomCount) ? `${record.liveRoomCount} 场` : '尚未核验'}<br><strong>历史观察：</strong>${esc(record.historySummary || '尚无历史观察记录')}<br><strong>消耗数据：</strong>${esc(spendLabels[record.spendStatus] || '待核验')}</p>
      <p class="rpa-note"><strong>下一步：</strong>${esc(record.nextStep || '等待后续数据核验')}</p>`;
    host.innerHTML = `<section class="panel" aria-labelledby="egoSetupTitle"><div class="panel-head"><div><div class="panel-title" id="egoSetupTitle">Ego 后台接入进度</div><div class="panel-subtitle">最近核验记录</div></div><span class="rpa-chip">${error ? '读取失败' : record?.configured ? '已保存核验记录' : '未配置'}</span></div><div class="panel-body">${content}<p class="rpa-note">这里记录上次核验结果；当前登录是否有效、直播状态和消耗权限需要重新核验。罗盘自动采集状态见上方账号面板。</p></div></section>`;
  }
  function refreshEgo() {
    if (egoLoading) return egoLoading;
    egoLoading = (async () => {
      try { renderEgo(await apiRequest('/api/rpa/ego/state')); }
      catch (error) { renderEgo(null, error.message); }
      finally { egoLoading = null; }
    })();
    return egoLoading;
  }
  function refresh() {
    refreshEgo();
    refreshQianchuanStatus();
    refreshQianchuanAccount();
    if (!credentials && !credentialsLoading) refreshCredentials();
    if (loading) return loading;
    loading = (async () => {
    try {
      state = await apiRequest('/api/rpa/state');
      coverageUnavailable = false;
      if (workspaceView === 'rooms' && !roomAccountsInitialized) {
        roomAccounts = new Set(state.accounts.map(item=>item.id)); roomAccountsInitialized = true;
      }
      render();
      status(`本机采集服务已连接 · ${state.accounts.length} 个账号 · 历史采样最多保留 ${state.retentionDays} 天`);
      if (account()) await loadRooms();
    } catch (e) {
      coverageUnavailable = true;
      renderCoverage();
      status(e.message, true);
    }
    finally { loading = null; }
    })();
    return loading;
  }
  function showQianchuanStatus(result, unavailable = false) {
    qianchuanState = qianchuanLabels[result?.state] ? result.state : 'unknown';
    qianchuanCheckUnavailable = unavailable;
    renderCoverage();
    const label = qianchuanLabels[qianchuanState];
    const home = $('qianchuanHomeStatus');
    if (home) { home.textContent = label; home.className = `rpa-provider-state ${qianchuanState === 'logged_in' ? 'ready' : 'pending'}`; }
    if (result?.lastSuccessAt) $('qianchuanLastCheck').textContent = date(result.lastSuccessAt);
    const card = document.querySelector('#rpaProviders .qianchuan-mark')?.closest('.rpa-provider-card');
    if (card && qianchuanAccount) renderQianchuanAccount(card);
  }
  function renderCredentials() {
    const summary = document.querySelector('[data-qianchuan-credentials-summary]');
    if (!summary) return;
    summary.textContent = credentials?.saved ? `已保存账号（${credentials.maskedAccount}）${credentials.hasPassword ? ' · 密码已存入系统凭据库' : ''}` : '尚未保存账号';
    document.querySelector('[data-qianchuan-credentials-clear]').hidden = !credentials?.saved;
  }
  function refreshCredentials() {
    if (credentialsLoading) return credentialsLoading;
    credentialsLoading = apiRequest('/api/rpa/providers/qianchuan/credentials')
      .then(result => { credentials = result; renderCredentials(); })
      .catch(error => { status(error.message, true); })
      .finally(() => { credentialsLoading = null; });
    return credentialsLoading;
  }
  async function saveCredentials(form, clear = false) {
    const button = clear ? form.querySelector('[data-qianchuan-credentials-clear]') : form.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      credentials = await apiRequest('/api/rpa/providers/qianchuan/credentials', {
        method:'POST', body:JSON.stringify(clear ? {clear:true} : {account:form.elements.account.value.trim(), password:form.elements.password.value}),
      });
      form.reset();
      renderCredentials();
      toast(clear ? '已清除系统凭据库中的账号。' : '账号已保存到系统凭据库，官网登录仍由你完成。');
    } catch (error) { status(error.message, true); toast(error.message); }
    finally { form.elements.password.value = ''; button.disabled = false; }
  }
  function refreshQianchuanStatus() {
    if (qianchuanLoading) return qianchuanLoading;
    qianchuanLoading = (async () => {
      try { showQianchuanStatus(await apiRequest('/api/rpa/providers/qianchuan/status')); }
      catch { showQianchuanStatus(null, true); }
      finally { qianchuanLoading = null; }
    })();
    return qianchuanLoading;
  }
  function renderQianchuanAccount(card) {
    let form = card.querySelector('[data-qianchuan-account-form]');
    if (!form) {
      card.insertAdjacentHTML('beforeend', `<form class="rpa-qianchuan-account" data-qianchuan-account-form><div class="rpa-qianchuan-account-head"><strong>当前使用的户</strong><span data-qianchuan-account-summary>尚未指定</span></div><div class="rpa-qianchuan-account-fields"><label>户名称<input name="name" type="text" maxlength="80" autocomplete="off" placeholder="填写户名称"></label><label>户 ID<input name="accountId" type="text" inputmode="numeric" maxlength="64" autocomplete="off" placeholder="填写户 ID（可选）"></label></div><div class="rpa-qianchuan-account-actions"><button type="submit" class="btn small primary">保存当前户</button><button type="button" class="btn small" data-qianchuan-enter>进入当前户</button><button type="button" class="btn small" data-qianchuan-account-clear hidden>清除</button></div><div class="rpa-qianchuan-entry-feedback" data-qianchuan-entry-feedback role="status" aria-live="polite" hidden></div><small>户 ID 留空会保留已保存的 ID；同场消耗按采样结果对账。</small></form>`);
      form = card.querySelector('[data-qianchuan-account-form]');
      if (qianchuanAccount?.name) form.elements.name.value = qianchuanAccount.name;
    }
    const current = qianchuanAccount;
    form.querySelector('[data-qianchuan-account-summary]').textContent = current?.configured ?
      [current.name, current.maskedId && `ID ${current.maskedId}`].filter(Boolean).join(' · ') : '尚未指定';
    form.querySelector('[data-qianchuan-account-clear]').hidden = !current?.configured;
  }
  function refreshQianchuanAccount() {
    if (qianchuanAccountLoading || qianchuanAccount) return qianchuanAccountLoading;
    qianchuanAccountLoading = (async () => {
      try {
        qianchuanAccount = await apiRequest('/api/rpa/providers/qianchuan/account');
        const card = document.querySelector('.qianchuan-mark')?.closest('.rpa-provider-card');
        if (card) {
          const form = card.querySelector('[data-qianchuan-account-form]');
          if (form && document.activeElement !== form.elements.name && document.activeElement !== form.elements.accountId)
            form.elements.name.value = qianchuanAccount.name || '';
          renderQianchuanAccount(card);
        }
        if (state) renderIdentity();
      } catch (error) { status(error.message, true); }
      finally { qianchuanAccountLoading = null; }
    })();
    return qianchuanAccountLoading;
  }
  async function saveQianchuanAccount(form, clear = false) {
    const button = form.querySelector(clear ? '[data-qianchuan-account-clear]' : '[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    const enterButton = form.querySelector('[data-qianchuan-enter]');
    enterButton.disabled = true;
    try {
      qianchuanAccount = await apiRequest('/api/rpa/providers/qianchuan/account', {
        method:'POST', body:JSON.stringify(clear ? {clear:true} : {
          name:form.elements.name.value, accountId:form.elements.accountId.value,
        }),
      });
      form.elements.name.value = qianchuanAccount.name || '';
      form.elements.accountId.value = '';
      renderQianchuanAccount(form.closest('.rpa-provider-card'));
      if (state) renderIdentity();
      const feedback = form.querySelector('[data-qianchuan-entry-feedback]');
      feedback.hidden = true;
      feedback.textContent = '';
      const message = clear ? '已清除当前户。' : '当前户已保存在本机；同场消耗按采样结果对账。';
      status(message); toast(message);
    } catch (error) { status(error.message, true); toast(error.message); }
    finally { button.disabled = false; enterButton.disabled = false; }
  }
  async function act(action, payload = {}) {
    if (actionBusy || !account()) return;
    actionBusy = true; const a = account();
    status(action === 'open' ? '正在打开罗盘窗口…' : action === 'login' ? '正在准备切换或重新登录…' : '正在提交操作…');
    try {
      if (action === 'monitor') payload = { enabled: !a.enabled };
      if (action === 'history') {
        const startDate = $('rpaHistoryStart').value, endDate = $('rpaHistoryEnd').value;
        payload = { startDate, endDate, reset: !a.history?.uid || a.history.uid !== a.uid ||
          a.history.startDate !== startDate || a.history.endDate !== endDate || a.history.complete };
      }
      if (action === 'history-batch-start') payload = {
        startDate: $('rpaHistoryStart').value, endDate: $('rpaHistoryEnd').value,
      };
      if (action === 'history-report') payload = { room };
      const endpoint = action === 'confirm-target' ? '/api/rpa/target' : `/api/rpa/accounts/${encodeURIComponent(a.id)}/${action}`;
      if (action === 'confirm-target') payload = { verifiedAccount:a.id };
      const result = await apiRequest(endpoint, {method:'POST', body:JSON.stringify(payload)});
      if (result?.cancelled) throw new Error('账号已暂停，本次历史读取已取消');
      toast(result?.warning || (action === 'open' ? '已打开罗盘窗口' : action === 'login' ? '自动同步已暂停，请在罗盘窗口切换或登录后检查当前达人' : action === 'verify' ? '已读取罗盘窗口当前达人，请核对与直播号是否一致' : action === 'confirm-target' ? '已将刚核验的达人设为当前直播号' : action === 'sync' ? '已开始同步，结果会自动显示' : action === 'history' ? '历史场次目录已更新' : action === 'history-report' ? '历史报表已保存到本机' : '设置已保存'));
      await refresh();
    } catch (e) { status(e.message, true); toast(e.message); }
    finally { actionBusy = false; if (state) render(); }
  }
  async function saveTarget(form) {
    const button = form.querySelector('[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    try {
      await apiRequest('/api/rpa/target', {method:'POST', body:JSON.stringify({name:form.elements.name.value.trim()})});
      await refresh();
      toast('当前直播号已保存；请核验罗盘窗口里的达人。');
    } catch (error) { status(error.message, true); toast(error.message); }
    finally { button.disabled = false; }
  }
  async function openQianchuanLogin(button) {
    if (!button || button.disabled) return;
    button.disabled = true;
    const original = button.textContent;
    button.textContent = '正在打开…';
    try {
      await apiRequest('/api/rpa/providers/qianchuan/login', { method:'POST', body:'{}' });
      if (qianchuanLoading) await qianchuanLoading;
      await refreshQianchuanStatus();
      toast(qianchuanState === 'logged_in' ? '千川已登录；同场消耗按采样结果对账。' : '千川窗口已打开。完成官网登录后，请检查登录状态。');
      status(qianchuanState === 'logged_in' ? '千川登录已确认；同场消耗按采样结果对账。' : '请在千川官网完成登录，再点“完成登录后检查”。');
    } catch (error) {
      status(error.message, true);
      toast(error.message);
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }
  async function checkQianchuanLogin(button) {
    if (!button || button.disabled) return;
    button.disabled = true;
    const original = button.textContent;
    button.textContent = '正在检查…';
    try {
      if (qianchuanLoading) await qianchuanLoading;
      showQianchuanStatus(await apiRequest('/api/rpa/providers/qianchuan/check', { method:'POST', body:'{}' }));
      const message = qianchuanState === 'logged_in' ? '千川登录已确认；同场消耗按采样结果对账。' :
        qianchuanState === 'needs_login' ? '千川尚未登录或会话已失效，请在官网完成登录。' : '暂无法确认千川登录状态，请检查官网页面。';
      status(message, qianchuanState !== 'logged_in'); toast(message);
    } catch (error) { status(error.message, true); toast(error.message); }
    finally { button.disabled = false; button.textContent = original; }
  }
  async function enterQianchuanAccount(button) {
    if (!button || button.disabled) return;
    const form = button.closest('form');
    const feedback = form.querySelector('[data-qianchuan-entry-feedback]');
    const show = (message, error = false) => {
      feedback.textContent = message;
      feedback.hidden = false;
      feedback.classList.toggle('error', error);
      status(message, error);
      toast(message);
    };
    button.disabled = true;
    const saveButton = form.querySelector('[type="submit"]');
    const clearButton = form.querySelector('[data-qianchuan-account-clear]');
    saveButton.disabled = true;
    clearButton.disabled = true;
    button.textContent = '正在进入…';
    try {
      if (form.elements.accountId.value.trim()) {
        show('请先保存填写的户 ID，再进入当前户。', true);
        return;
      }
      if (qianchuanAccountLoading) await qianchuanAccountLoading;
      if (!qianchuanAccount) await refreshQianchuanAccount();
      if (!qianchuanAccount?.maskedId) {
        show('请先在「当前使用的户」填写并保存户 ID。', true);
        return;
      }
      feedback.textContent = '正在官网查找并进入当前户…';
      feedback.hidden = false;
      feedback.classList.remove('error');
      const result = await apiRequest('/api/rpa/providers/qianchuan/enter', { method:'POST', body:'{}' });
      if (result?.entered !== true) throw new Error('未能确认已进入当前户，请检查千川窗口。');
      show('已进入当前户；同场消耗按采样结果对账。');
    } catch (error) { show(error.message || '进入当前户失败，请检查千川窗口。', true); }
    finally {
      button.disabled = false;
      saveButton.disabled = false;
      clearButton.disabled = false;
      button.textContent = '进入当前户';
    }
  }
  function connect() {
    openModal('连接罗盘账号', '<div class="field"><label for="rpaAccountName">账号备注</label><input id="rpaAccountName" maxlength="60" placeholder="例如：我的直播账号" autocomplete="off"><div class="field-help">随后会打开独立的浏览器窗口，请在罗盘官网选择密码或扫码登录。每个连接的登录状态保留在各自的本机会话中，直到官网会话失效。</div></div>', '<button class="btn" id="rpaCancel">取消</button><button class="btn primary" id="rpaCreate">打开罗盘并连接</button>');
    $('rpaCancel').onclick = closeModal;
    $('rpaCreate').onclick = async () => {
      const button = $('rpaCreate'); button.disabled = true; button.textContent = '正在连接…';
      try {
        const result = await apiRequest('/api/rpa/accounts', {method:'POST', body:JSON.stringify({ label:$('rpaAccountName').value || '我的罗盘账号' })});
        if (loading) await loading;
        selected = result.account.id; closeModal(); await refresh(); await act('open');
      } catch (e) { toast(e.message); button.disabled = false; button.textContent = '打开罗盘并连接'; }
    };
    $('rpaAccountName').focus();
  }
  function confirmRemoveAccount(id) {
    const item = state?.accounts.find(account => account.id === id);
    if (!item) return;
    const names = [item.name, item.observedName, item.label];
    const isCurrent = names.includes('雪梨老师阅读100篇') ||
      (!!state.targetName && names.includes(state.targetName));
    openModal('移除罗盘连接', `<p>确定移除「${esc(item.name || item.label)}」？此连接会从列表和自动同步中移除；本机历史记录与官网浏览器会话保留。</p>${isCurrent ? '<p class="rpa-remove-warning">这是当前直播号。移除后当前直播号将没有可用的罗盘连接，采集与关联会中断。</p>' : ''}`,
      '<button type="button" class="btn" id="rpaRemoveCancel">取消</button><button type="button" class="btn primary" id="rpaRemoveConfirm">确认移除</button>');
    $('rpaRemoveCancel').onclick = closeModal;
    $('rpaRemoveConfirm').onclick = async () => {
      const button = $('rpaRemoveConfirm');
      button.disabled = true;
      try {
        await apiRequest(`/api/rpa/accounts/${encodeURIComponent(id)}/remove`, {method:'POST', body:'{}'});
        if (selected === id) selected = '';
        roomAccounts.delete(id);
        renderedAccount = '';
        closeModal();
        if (loading) await loading;
        await refresh();
        toast('罗盘连接已移除；本机历史记录和官网会话已保留。');
      } catch (error) { toast(error.message); button.disabled = false; }
    };
  }
  async function exportData() {
    if (!room) return;
    try {
      const data = await apiRequest(`/api/rpa/session?account=${encodeURIComponent(selected)}&room=${encodeURIComponent(room)}&raw=1`);
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type:'application/json'}));
      const link = document.createElement('a'); link.href = url; link.download = `罗盘场次-${room}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { toast(e.message); }
  }
  async function refreshRoomDirectory() {
    roomWorkspaceData = null; roomWorkspaceKey = ''; roomWorkspaceError = '';
    await refresh();
    if (workspaceView === 'rooms') loadRoomWorkspace();
  }
  async function openRoomDetail(accountId, roomId) {
    await loadAllRoomsForAccount(accountId);
    selected = accountId; room = roomId;
    const known = allStoredRooms(accountId);
    const index = known.findIndex(item=>item.id===roomId);
    roomPage = index >= 0 ? Math.floor(index/50) : 0;
    workspaceView = 'settings'; localStorage.setItem('rpaWorkspaceView',workspaceView);
    renderIdentity(); renderWorkspaceView(); await loadRooms();
  }
  $('rpaConnect').onclick = connect;
  $('view-business').addEventListener('submit', event => {
    const targetForm = event.target.closest('[data-rpa-target-form]');
    if (targetForm) { event.preventDefault(); saveTarget(targetForm); return; }
    const credentialsForm = event.target.closest('[data-qianchuan-credentials-form]');
    if (credentialsForm) { event.preventDefault(); saveCredentials(credentialsForm); return; }
    const form = event.target.closest('[data-qianchuan-account-form]');
    if (!form) return;
    event.preventDefault();
    saveQianchuanAccount(form);
  });
  $('view-business').addEventListener('click', event => {
    const clearCredentials = event.target.closest('[data-qianchuan-credentials-clear]');
    if (clearCredentials) { saveCredentials(clearCredentials.closest('form'), true); return; }
    const removeAccount = event.target.closest('[data-rpa-remove]');
    if (removeAccount) { confirmRemoveAccount(removeAccount.dataset.rpaRemove); return; }
    const hourlyRefresh = event.target.closest('[data-rpa-hourly-refresh]');
    if (hourlyRefresh && selected && room) {
      hourlyRefresh.disabled = true;
      apiRequest('/api/rpa/hourly/refresh', { method: 'POST', body: JSON.stringify({ account: selected, room }) })
        .then(result => toast(qianchuanSampleMessage(result.status) || '千川累计快照采样结束。'))
        .catch(error => toast(error.message)).then(() => refresh())
        .finally(() => { hourlyRefresh.disabled = false; });
      return;
    }
    const qianchuanClear = event.target.closest('[data-qianchuan-account-clear]');
    if (qianchuanClear) { saveQianchuanAccount(qianchuanClear.closest('form'), true); return; }
    const qianchuanEnter = event.target.closest('[data-qianchuan-enter]');
    if (qianchuanEnter) { enterQianchuanAccount(qianchuanEnter); return; }
    const qianchuanLogin = event.target.closest('[data-qianchuan-login]');
    if (qianchuanLogin) { openQianchuanLogin(qianchuanLogin); return; }
    const qianchuanCheck = event.target.closest('[data-qianchuan-check]');
    if (qianchuanCheck) { checkQianchuanLogin(qianchuanCheck); return; }
    const tab = event.target.closest('[data-rpa-view]');
    if (tab) {
      workspaceView = tab.dataset.rpaView;
      localStorage.setItem('rpaWorkspaceView',workspaceView);
      if (workspaceView === 'rooms') {
        if (!roomAccountsInitialized) { roomAccounts = new Set(state.accounts.map(item=>item.id)); roomAccountsInitialized = true; }
        renderWorkspaceView();
        for (const item of selectedAccounts()) loadAccountSummary(item.id);
      } else renderWorkspaceView();
      return;
    }
    const item = event.target.closest('[data-rpa-account]');
    if (item) {
      selected = item.dataset.rpaAccount; room = ''; roomPage = 0; roomPageView = 0; roomList = null;
      detailVersion++; roomListVersion++; summaryVersion++; summaryKey = ''; render();
      if (workspaceView === 'settings') loadRooms();
      else loadAccountSummary(selected);
      return;
    }
    const roomDetail = event.target.closest('[data-room-detail]');
    if (roomDetail) { openRoomDetail(roomDetail.dataset.roomAccount, roomDetail.dataset.roomDetail); return; }
    const openAccount = event.target.closest('[data-open-account]');
    if (openAccount) { selected = openAccount.dataset.openAccount; workspaceView='settings'; localStorage.setItem('rpaWorkspaceView',workspaceView); renderIdentity(); renderWorkspaceView(); loadRooms(); return; }
    const page = event.target.closest('[data-room-page]');
    if (page) { roomPageView = Math.max(0,roomPageView+(page.dataset.roomPage==='next'?1:-1)); renderWorkspaceView(); return; }
    const sort = event.target.closest('[data-room-sort]');
    if (sort) {
      const key = sort.dataset.roomSort;
      roomSortDirection = roomSort === key && roomSortDirection === 'asc' ? 'desc' : 'asc';
      roomSort = key; roomPageView = 0; roomWorkspaceData = null; roomWorkspaceKey = '';
      renderWorkspaceView(); return;
    }
    const preset = event.target.closest('[data-range-preset]');
    if (preset) { setRangePreset(preset.dataset.rangePreset); roomPageView=0; renderWorkspaceView(); for (const item of selectedAccounts()) loadAccountSummary(item.id); return; }
    const chartButton = event.target.closest('[data-chart-mode]');
    if (chartButton) { chartMode=chartButton.dataset.chartMode; renderWorkspaceView(); return; }
    const action = event.target.closest('[data-rpa-action]')?.dataset.rpaAction;
    if (action === 'connect') connect();
    else if (action === 'export') exportData();
    else if (action === 'rooms-export') exportRoomRows();
    else if (action === 'rooms-refresh') refreshRoomDirectory();
    else if (action === 'rooms-import') importRoomDirectories();
    else if (action === 'rooms-batch') batchSyncRooms();
    else if (action === 'custom-metrics') chooseCustomMetrics();
    else if (action) act(action);
  });
  $('view-business').addEventListener('change', event => {
    const target = event.target;
    if (target.matches('[data-range-start], [data-range-end]')) {
      const start = $('rpaWorkspaceView').querySelector('[data-range-start]')?.value || rangeStart;
      const end = $('rpaWorkspaceView').querySelector('[data-range-end]')?.value || rangeEnd;
      if (changeRange(start,end)) {
        accountSummaries.clear(); summaryVersion++; summaryKey=''; roomPageView=0; renderWorkspaceView();
        for (const item of selectedAccounts()) loadAccountSummary(item.id);
        if (workspaceView==='settings') { if ($('rpaHistoryStart')) $('rpaHistoryStart').value=start; if ($('rpaHistoryEnd')) $('rpaHistoryEnd').value=end; }
      } else renderWorkspaceView();
      return;
    }
    if (target.matches('[data-platform]')) { platformFilter=target.dataset.platform; renderWorkspaceView(); return; }
    if (target.matches('[data-room-platform]')) { roomPlatformFilter=target.value; roomPageView=0; renderWorkspaceView(); return; }
    if (target.matches('[data-omit-live]')) { omitLiveRooms=target.checked; roomPageView=0; renderWorkspaceView(); return; }
    if (target.matches('[data-select-all-accounts]')) {
      roomAccounts = target.checked ? new Set(state.accounts.map(item=>item.id)) : new Set();
      roomAccountsInitialized = true;
      roomPageView=0; renderWorkspaceView();
      for (const item of selectedAccounts()) loadAccountSummary(item.id);
      return;
    }
    if (target.matches('[data-room-account-check]')) {
      if (target.checked) roomAccounts.add(target.dataset.roomAccountCheck); else roomAccounts.delete(target.dataset.roomAccountCheck);
      roomAccountsInitialized = true;
      roomPageView=0; renderWorkspaceView();
      const item=state.accounts.find(account=>account.id===target.dataset.roomAccountCheck);
      if (target.checked && item) loadAccountSummary(item.id);
      return;
    }
    if (target.matches('[data-exact-values]')) { exactValues=target.checked; renderWorkspaceView(); return; }
    if (target.matches('[data-aggregation]')) { aggregationMode=target.value; roomPageView=0; renderWorkspaceView(); }
  });
  window.LiveRpa = { refresh };
  workspaceView = 'settings';
  setRangePreset('30');
  refreshCredentials();
  setInterval(() => { if (currentView === 'business' && !document.hidden) refresh(); }, 5000);
  if (currentView === 'business') refresh();
})();
