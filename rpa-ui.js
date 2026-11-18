(() => {
  let state = null, selected = localStorage.getItem('rpaAccount') || '';
  let loading = null, actionBusy = false, renderedAccount = '';
  let qianchuanState = 'unknown', qianchuanLoading = null;
  let coverageUnavailable = false, qianchuanCheckUnavailable = false;
  let qianchuanAccount = null, qianchuanAccountLoading = null;
  let credentials = null, credentialsLoading = null;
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
  const account = () => state?.accounts.find(a => a.id === selected);
  const retryAfter = a => {
    const deadlines = [a?.retryAfter, a?.historyBatch?.status === 'rate_limited' ? a.historyBatch.retryAfter : null]
      .filter(value => value && Date.parse(value) > Date.now());
    return deadlines.sort((left, right) => Date.parse(right) - Date.parse(left))[0] || null;
  };
  function status(message, error = false) { $('rpaStatus').textContent = message; $('rpaStatus').classList.toggle('error', error); }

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
    const latestSuccess = sampled && (!hasTime(last) || Date.parse(sampledAt) > Date.parse(last)) ? sampledAt : last;
    write('Qianchuan', qStatus, latestSuccess, qReason);
  }
  function render() {
    if (state.accounts.length && !account()) selected = state.accounts[0].id;
    renderCoverage();
    renderProviderStatus();
    renderIdentity();
    if (!account()) {
      $('rpaWorkspace').innerHTML = '<p class="rpa-note">尚无罗盘连接。请在数据源登录区添加账号。</p>';
      renderedAccount = '';
      return;
    }
    localStorage.setItem('rpaAccount', selected);
    renderCollection();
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
  function renderCollection() {
    const a = account();
    if (renderedAccount !== selected || !$('rpaAccountList')) {
      const bounds = state.historyBounds || {earliest:'', latest:''};
      const startDate = a.history?.startDate || bounds.earliest;
      const endDate = a.history?.endDate || bounds.latest;
      $('rpaWorkspace').innerHTML = `<div class="rpa-layout">
        <aside class="panel">
          <div class="panel-head"><h3 class="panel-title">本机罗盘连接</h3></div>
          <div id="rpaAccountList"></div>
        </aside>
        <div class="rpa-main">
          <section class="panel" aria-labelledby="rpaCollectionTitle">
            <div class="panel-head"><h3 class="panel-title" id="rpaCollectionTitle">罗盘采集</h3></div>
            <div class="rpa-toolbar">
              <button class="btn primary" data-rpa-action="sync" id="rpaSync">立即同步</button>
              <button class="btn" data-rpa-action="monitor" id="rpaToggle">暂停同步</button>
              <label for="rpaInterval">同步间隔</label>
              <select id="rpaInterval" aria-label="同步间隔" disabled><option value="3600">1 小时</option></select>
            </div>
            <div id="rpaAccountError"></div><div class="rpa-meta" id="rpaMeta"></div>
            <p class="rpa-note rpa-window-note">采集期间请保留罗盘窗口；关闭窗口会暂停自动同步。</p>
          </section>
          <section class="panel" aria-labelledby="rpaHistoryTitle">
            <div class="panel-head"><h3 class="panel-title" id="rpaHistoryTitle">历史采集</h3></div>
            <div class="panel-body">
              <div class="rpa-history-dates">
                <label for="rpaHistoryStart">开始日期<input id="rpaHistoryStart" type="date" min="${esc(bounds.earliest)}" max="${esc(bounds.latest)}" value="${esc(startDate)}"></label>
                <label for="rpaHistoryEnd">结束日期<input id="rpaHistoryEnd" type="date" min="${esc(bounds.earliest)}" max="${esc(bounds.latest)}" value="${esc(endDate)}"></label>
              </div>
              <div class="button-row rpa-history-actions">
                <button class="btn small" data-rpa-action="history" id="rpaHistory" type="button">导入历史场次</button>
                <button class="btn small" data-rpa-action="history-batch-start" id="rpaBatchStart" type="button">回填历史报表</button>
                <button class="btn small" data-rpa-action="history-batch-pause" id="rpaBatchPause" type="button" hidden>暂停回填</button>
              </div>
              <p class="rpa-note" id="rpaHistoryStatus"></p>
              <p class="rpa-note" id="rpaBatchStatus"></p>
            </div>
          </section>
        </div>
      </div>`;
      renderedAccount = selected;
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
    const error = a.error?.replace('请查看同步记录。', '');
    $('rpaAccountError').innerHTML = error ? `<div class="rpa-account-error">${esc(error)}</div>` : '';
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
  }
  function refresh() {
    refreshQianchuanStatus();
    refreshQianchuanAccount();
    if (!credentials && !credentialsLoading) refreshCredentials();
    if (loading) return loading;
    loading = (async () => {
      try {
        state = await apiRequest('/api/rpa/state');
        coverageUnavailable = false;
        render();
        status('本机采集服务已连接');
      } catch (e) {
        coverageUnavailable = true;
        renderCoverage();
        status(e.message, true);
      } finally { loading = null; }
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
  async function act(action) {
    if (actionBusy || !account()) return;
    actionBusy = true; const a = account();
    status(action === 'open' ? '正在打开罗盘窗口…' : action === 'login' ? '正在准备切换或重新登录…' : '正在提交操作…');
    try {
      let payload = {};
      if (action === 'monitor') payload = { enabled: !a.enabled };
      if (action === 'history') {
        const startDate = $('rpaHistoryStart').value, endDate = $('rpaHistoryEnd').value;
        payload = { startDate, endDate, reset: !a.history?.uid || a.history.uid !== a.uid ||
          a.history.startDate !== startDate || a.history.endDate !== endDate || a.history.complete };
      }
      if (action === 'history-batch-start') payload = {
        startDate: $('rpaHistoryStart').value, endDate: $('rpaHistoryEnd').value,
      };
      const endpoint = action === 'confirm-target' ? '/api/rpa/target' : `/api/rpa/accounts/${encodeURIComponent(a.id)}/${action}`;
      if (action === 'confirm-target') payload = { verifiedAccount:a.id };
      const result = await apiRequest(endpoint, {method:'POST', body:JSON.stringify(payload)});
      if (result?.cancelled) throw new Error('账号已暂停，本次历史读取已取消');
      toast(result?.warning || (action === 'open' ? '已打开罗盘窗口' : action === 'login' ? '自动同步已暂停，请在罗盘窗口切换或登录后检查当前达人' : action === 'verify' ? '已读取罗盘窗口当前达人，请核对与直播号是否一致' : action === 'confirm-target' ? '已将刚核验的达人设为当前直播号' : action === 'sync' ? '已开始同步，结果会自动显示' : action === 'history' ? '历史场次目录已更新' : '设置已保存'));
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
        renderedAccount = '';
        closeModal();
        if (loading) await loading;
        await refresh();
        toast('罗盘连接已移除；本机历史记录和官网会话已保留。');
      } catch (error) { toast(error.message); button.disabled = false; }
    };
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
    const qianchuanClear = event.target.closest('[data-qianchuan-account-clear]');
    if (qianchuanClear) { saveQianchuanAccount(qianchuanClear.closest('form'), true); return; }
    const qianchuanEnter = event.target.closest('[data-qianchuan-enter]');
    if (qianchuanEnter) { enterQianchuanAccount(qianchuanEnter); return; }
    const qianchuanLogin = event.target.closest('[data-qianchuan-login]');
    if (qianchuanLogin) { openQianchuanLogin(qianchuanLogin); return; }
    const qianchuanCheck = event.target.closest('[data-qianchuan-check]');
    if (qianchuanCheck) { checkQianchuanLogin(qianchuanCheck); return; }
    const item = event.target.closest('[data-rpa-account]');
    if (item) {
      selected = item.dataset.rpaAccount;
      render();
      return;
    }
    const action = event.target.closest('[data-rpa-action]')?.dataset.rpaAction;
    if (['open', 'login', 'verify', 'confirm-target', 'sync', 'monitor',
      'history', 'history-batch-start', 'history-batch-resume', 'history-batch-pause'].includes(action)) {
      act(action);
    }
  });
  window.LiveRpa = { refresh };
  refreshCredentials();
  setInterval(() => { if (currentView === 'business' && !document.hidden) refresh(); }, 5000);
  if (currentView === 'business') refresh();
})();
