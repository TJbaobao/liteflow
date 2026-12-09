// 数据统计页：需求流转的时效。每条需求在每个阶段停了多久，其中多少是智能体在执行、多少是在等人处理。
// 数据来自主服务的 /api/stats/timeliness：进入页面、改筛选条件时取，页面开着时每分钟更新一次（还没走完的需求，时间一直在变）。
// 这个文件在 app.js 之前加载，共用它定义的 $、fetchJson、escapeHtml、dashboardTeams、formatTime；事件监听放在 setupStatsPage() 里，由 app.js 调用

let statsRangeDays = 0;   // 只看最近几天登记的需求，0 表示全部
let statsTeamId = '';     // 只看某个团队的需求，空字符串表示全部团队
let statsData = null;     // 最近一次取到的统计结果
let statsLoadedAt = 0;    // 最近一次取到结果的时间
let statsRequest = 0;     // 请求编号，晚回来的旧结果不采用
const statsChartScroll = {};   // 用户横向滚动过的趋势图（按第几张记）滚到了哪里；没滚动过的图每次都显示最靠后的日子
let statsTeamsDrawnWith = ''; // 上次画的时候团队列表的样子

// 毫秒写成“2 分 4 秒”“3 小时 12 分”这样的文字
function formatDuration(ms) {
  const seconds = Math.round(Math.max(0, ms || 0) / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} 天 ${hours % 24} 小时` : `${days} 天`;
}

// 趋势图的柱顶只写数字，单位统一写在标题里：最长的达到 6 小时用小时，否则用分钟
function statsChartScale(maxMs) {
  return maxMs >= 6 * 3600000 ? { unit: '小时', size: 3600000 } : { unit: '分钟', size: 60000 };
}
const statsChartValue = (ms, scale) => {
  const value = ms / scale.size;
  return value >= 10 ? String(Math.round(value)) : value.toFixed(1);
};

const statsPercent = share => `${Math.round((share || 0) * 100)}%`;
const statsDayLabel = date => {
  const [, month, day] = date.split('-');
  return `${Number(month)}/${Number(day)}`;
};

function statsCard(icon, color, label, value, note) {
  return `<article class="mini-stat-card"><div class="stat-icon ${color}">${icon}</div><div><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong>${note ? `<small class="stats-note">${escapeHtml(note)}</small>` : ''}</div></article>`;
}

// 一句话的结论：平均多久走完、时间花在哪里
function statsInsight(summary) {
  if (!summary.tasks) return '';
  if (!summary.done) return `共 ${summary.tasks} 条需求有流转记录，都还没有走完；走完后这里会有交付周期的分析。`;
  const parts = [`${summary.done} 条已走完的需求平均 ${formatDuration(summary.avgCycleMs)} 走完，其中智能体执行 ${statsPercent(summary.executeShare)}、等人处理 ${statsPercent(summary.waitShare)}`];
  if (summary.slowestStage) parts.push(`执行最久的阶段是“${summary.slowestStage.stage}”（平均 ${formatDuration(summary.slowestStage.ms)}）`);
  if (summary.longestWaitStage) parts.push(`等人最久的是“${summary.longestWaitStage.stage}”（平均 ${formatDuration(summary.longestWaitStage.ms)}）`);
  if (summary.failures) parts.push(`执行失败或未完成 ${summary.failures} 次（共 ${summary.runs} 次执行）`);
  return `${parts.join('；')}。`;
}

// 一根横条：长度是 value 占 scale 的比例
function statsBar(kind, value, scale, title) {
  const width = value > 0 && scale > 0 ? Math.max(2, Math.round((value / scale) * 100)) : 0;
  return `<div class="stats-bar ${kind}" title="${escapeHtml(title)}"><i style="width:${width}%"></i></div>`;
}

function renderStatsStages(stages) {
  const rows = stages.filter(stage => stage.visits || stage.ongoing);
  if (!rows.length) return '<div class="empty">还没有流转记录</div>';
  // 执行和等待用同一个比例，长短可以直接比
  const scale = Math.max(1, ...rows.map(stage => Math.max(stage.avgExecuteMs, stage.avgWaitMs)));
  return `<table class="stats-table"><thead><tr><th>阶段</th><th>次数</th><th>智能体执行（平均）</th><th>最长一次</th><th>等人处理（平均）</th><th>最长一次</th><th>失败</th></tr></thead><tbody>${rows.map(stage => `<tr>
    <td>${escapeHtml(stage.stage)}${stage.ongoing ? `<span class="stats-ongoing">进行中 ${stage.ongoing}</span>` : ''}</td>
    <td>${stage.visits}</td>
    <td><div class="stats-bar-cell">${statsBar('execute', stage.avgExecuteMs, scale, stage.runs ? `平均 ${formatDuration(stage.avgExecuteMs)}，共执行 ${stage.runs} 次` : '这个阶段不由智能体执行')}<span>${stage.runs ? formatDuration(stage.avgExecuteMs) : '—'}</span></div></td>
    <td>${stage.runs ? formatDuration(stage.maxExecuteMs) : '—'}</td>
    <td><div class="stats-bar-cell">${statsBar('wait', stage.avgWaitMs, scale, stage.visits ? `平均 ${formatDuration(stage.avgWaitMs)}` : '')}<span>${stage.visits ? formatDuration(stage.avgWaitMs) : '—'}</span></div></td>
    <td>${stage.visits ? formatDuration(stage.maxWaitMs) : '—'}</td>
    <td>${stage.failures || ''}</td>
  </tr>`).join('')}</tbody></table>`;
}

function renderStatsAgents(agents) {
  if (!agents.length) return '<div class="empty">还没有执行记录</div>';
  return `<table class="stats-table"><thead><tr><th>智能体</th><th>执行次数</th><th>平均用时</th><th>累计用时</th><th>失败</th></tr></thead><tbody>${agents.map(agent => `<tr><td>${escapeHtml(agent.name)}</td><td>${agent.runs}</td><td>${formatDuration(agent.avgMs)}</td><td>${formatDuration(agent.totalMs)}</td><td>${agent.failures || ''}</td></tr>`).join('')}</tbody></table>`;
}

// 一天一组柱子。bars 里每项是 [样式, 数值]，max 是纵轴的最大值；label 是柱顶的文字
function statsColumn(day, bars, max, label, title) {
  return `<div class="stats-chart-col" title="${escapeHtml(title)}">
    <span class="stats-chart-value">${escapeHtml(label)}</span>
    <div class="stats-chart-bars">${bars.map(([kind, value]) => (value > 0 ? `<i class="${kind}" style="height:${Math.max(5, Math.round((value / max) * 100))}%"></i>` : '')).join('')}</div>
    <span class="stats-chart-label">${statsDayLabel(day.date)}</span>
  </div>`;
}

function renderStatsTrend(days) {
  if (!days.length) return '<div class="empty">还没有数据</div>';
  const maxCount = Math.max(1, ...days.map(day => Math.max(day.created, day.done)));
  const maxCycle = Math.max(1, ...days.filter(day => day.done).map(day => day.avgCycleMs));
  const scale = statsChartScale(maxCycle);
  const chart = (title, body) => `<div class="stats-chart-block"><div class="stats-chart-title">${title}</div><div class="stats-chart-scroll"><div class="stats-chart">${body}</div></div></div>`;
  return `<div class="stats-charts">
    ${chart('每天登记和走完的需求数', days.map(day => statsColumn(day, [['created', day.created], ['done', day.done]], maxCount, '', `${statsDayLabel(day.date)}：登记 ${day.created} 条，走完 ${day.done} 条`)).join(''))}
    ${chart(`当天走完的需求的平均周期（${scale.unit}）`, days.map(day => statsColumn(day, [['cycle', day.avgCycleMs]], maxCycle, day.done ? statsChartValue(day.avgCycleMs, scale) : '', `${statsDayLabel(day.date)}：平均 ${formatDuration(day.avgCycleMs)}`)).join(''))}
  </div>`;
}

function renderStatsRequirements(requirements) {
  if (!requirements.length) return '<div class="empty">还没有流转记录</div>';
  const teamName = teamId => (dashboardTeams || []).find(team => team.id === teamId)?.name || '未分配团队';
  const maxCycle = Math.max(1, ...requirements.map(item => item.cycleMs));
  return requirements.map(item => {
    // 和最长的需求按比例画；很短的需求整条至少画到 4%，各段之间仍然按比例
    const total = item.spans.reduce((amount, span) => amount + span.executeMs + span.waitMs + span.pendingMs, 0);
    const factor = total > 0 ? Math.max(1, (0.04 * maxCycle) / total) : 1;
    const segment = (kind, ms, title) => (ms > 0 ? `<i class="${kind}" style="width:${((ms * factor) / maxCycle) * 100}%" title="${escapeHtml(title)}"></i>` : '');
    const bar = item.spans.flatMap(span => [
      segment('execute', span.executeMs, `${span.stage}：智能体执行 ${formatDuration(span.executeMs)}`),
      segment('wait', span.waitMs, `${span.stage}：等人处理 ${formatDuration(span.waitMs)}`),
      segment('ongoing', span.pendingMs, `${span.stage}：进行中 ${formatDuration(span.pendingMs)}`)
    ]).join('');
    return `<div class="stats-req">
      <div><div class="stats-req-title">${escapeHtml(item.title)}</div><div class="stats-req-meta">${escapeHtml(teamName(item.teamId))} · ${formatTime(item.createdAt)} 登记${item.doneAt ? '' : ` · 停在“${escapeHtml(item.currentStage)}”`}</div></div>
      <div class="stats-req-cycle">${item.doneAt ? '' : '<span>已用</span>'}${formatDuration(item.cycleMs)}</div>
      <div class="stats-stack">${bar}</div>
    </div>`;
  }).join('');
}

const statsLegend = '<span class="stats-legend"><i class="execute"></i>智能体执行<i class="wait"></i>等人处理<i class="ongoing"></i>进行中</span>';

// 团队筛选项跟着团队列表走，选中的团队还在时保留选择
function syncStatsTeamSelect() {
  const select = $('statsTeamSelect');
  const ids = (dashboardTeams || []).map(team => team.id);
  if (statsTeamId && !ids.includes(statsTeamId)) statsTeamId = '';
  if (select.dataset.teams === ids.join()) return;
  select.innerHTML = '<option value="">全部团队</option>' + (dashboardTeams || []).map(team => `<option value="${escapeHtml(team.id)}">${escapeHtml(team.name)}</option>`).join('');
  select.dataset.teams = ids.join();
  select.value = statsTeamId;
}

const statsTeamsKey = () => (dashboardTeams || []).map(team => `${team.id}:${team.name}`).join('|');
// 每条需求上要显示团队名，而页面刚打开时统计结果可能比团队列表先回来，所以团队列表变了（新增、改名）要重画一次
function syncStatsTeams() {
  if (!statsData || statsTeamsKey() === statsTeamsDrawnWith) return;
  renderStatsPage();
}

function renderStatsPage() {
  const content = $('statsContent');
  if (!content) return;
  syncStatsTeamSelect();
  syncStatsRangeTabs();
  statsTeamsDrawnWith = statsTeamsKey();
  // 第一次的结果还没回来时保留“统计中”
  if (!statsData) return;
  const { summary, stages, agents, days, requirements, untracked } = statsData;
  const finished = summary.done > 0;
  content.innerHTML = `
    <div class="overview-stat-grid">
      ${statsCard('◇', 'violet', '有流转记录的需求', `${summary.tasks} 条`, `已走完 ${summary.done} 条，进行中 ${summary.ongoing} 条`)}
      ${statsCard('✓', 'green', '平均交付周期', finished ? formatDuration(summary.avgCycleMs) : '—', finished ? `中位数 ${formatDuration(summary.medianCycleMs)}，最长 ${formatDuration(summary.maxCycleMs)}` : '还没有走完的需求')}
      ${statsCard('◎', 'blue', '每条需求的执行时间', finished ? formatDuration(summary.avgExecuteMs) : '—', finished ? `占交付周期的 ${statsPercent(summary.executeShare)}` : '—')}
      ${statsCard('◐', 'orange', '每条需求的等待时间', finished ? formatDuration(summary.avgWaitMs) : '—', finished ? `占交付周期的 ${statsPercent(summary.waitShare)}` : '—')}
      ${statsCard('!', 'pink', '执行失败或未完成', `${summary.failures} 次`, `共执行 ${summary.runs} 次`)}
    </div>
    <div class="stats-insight">${escapeHtml(statsInsight(summary))}</div>
    <section class="stats-panel"><div class="stats-panel-header"><h2>各阶段时效</h2>${statsLegend}</div><div class="stats-panel-body">${renderStatsStages(stages)}</div></section>
    <div class="stats-columns">
      <div>
        <section class="stats-panel"><div class="stats-panel-header"><h2>智能体时效</h2></div><div class="stats-panel-body">${renderStatsAgents(agents)}</div></section>
        <section class="stats-panel"><div class="stats-panel-header"><h2>统计口径</h2></div><div class="stats-panel-body"><ul class="stats-rules">
          <li>交付周期：从登记到走完的时间，还没走完的算到现在。</li>
          <li>智能体执行：进入一个阶段（或上一次执行结束）到这次执行结束。</li>
          <li>等人处理：上一件事结束，到人点“开始”“通过”或拖动卡片之间的时间；按规则自动流转的不算。</li>
          <li>只统计有流转记录的需求，失败或未完成的执行也算一次。</li>
        </ul></div></section>
      </div>
      <section class="stats-panel"><div class="stats-panel-header"><h2>交付趋势</h2><span class="stats-legend"><i class="created"></i>登记<i class="done"></i>走完<i class="cycle"></i>平均周期</span></div><div class="stats-panel-body">${renderStatsTrend(days)}</div></section>
    </div>
    <section class="stats-panel"><div class="stats-panel-header"><h2>每条需求的周期</h2>${statsLegend}</div><div class="stats-panel-body">${renderStatsRequirements(requirements)}</div></section>
    ${untracked ? `<p class="form-hint">另有 ${untracked} 条需求没有流转记录，没有计入统计。</p>` : ''}`;
  // 重新画会把趋势图的横向滚动位置清掉：用户滚动过的图还停在原来的位置，没滚动过的显示最靠后的日子
  document.querySelectorAll('#statsContent .stats-chart-scroll').forEach((element, index) => {
    element.scrollLeft = statsChartScroll[index] ?? element.scrollWidth;
  });
}

// 时间范围的按钮上标出当前选的是哪个
function syncStatsRangeTabs() {
  document.querySelectorAll('[data-stats-range]').forEach(button => button.classList.toggle('active', Number(button.dataset.statsRange) === statsRangeDays));
}

async function loadStatsPage() {
  const request = ++statsRequest;
  const query = new URLSearchParams({ days: String(statsRangeDays), teamId: statsTeamId });
  // 已经有结果时不清空页面，等新结果回来直接换上
  if (!statsData) $('statsContent').innerHTML = '<div class="loading">统计中…</div>';
  try {
    const data = await fetchJson(`/api/stats/timeliness?${query}`);
    // 用户又改了筛选条件，晚回来的结果不用
    if (request !== statsRequest) return;
    statsData = data;
    statsLoadedAt = Date.now();
    renderStatsPage();
  } catch (error) {
    if (request !== statsRequest) return;
    statsData = null;
    $('statsContent').innerHTML = `<div class="error-banner">统计读取失败：${escapeHtml(error.message)}</div>`;
  }
}

// 进入页面时和页面开着时（跟着看板的 15 秒刷新）调用：一分钟内刚取过就不管，否则重新取
function showStatsPage() {
  if (statsData && Date.now() - statsLoadedAt < 60000) return;
  loadStatsPage();
}

function setupStatsPage() {
  $('statsRangeTabs').addEventListener('click', event => {
    const button = event.target.closest('[data-stats-range]');
    if (!button) return;
    statsRangeDays = Number(button.dataset.statsRange);
    syncStatsRangeTabs();
    loadStatsPage();
  });
  $('statsTeamSelect').addEventListener('change', event => {
    statsTeamId = event.target.value;
    loadStatsPage();
  });
  $('statsRefreshButton').addEventListener('click', () => loadStatsPage());
  // scroll 事件不冒泡，在捕获阶段监听：用户把某张趋势图滚离开最右端时记下位置，重新画完还停在那里
  $('statsContent').addEventListener('scroll', event => {
    const element = event.target;
    if (!element.classList?.contains('stats-chart-scroll')) return;
    const index = [...document.querySelectorAll('#statsContent .stats-chart-scroll')].indexOf(element);
    if (element.scrollLeft + element.clientWidth >= element.scrollWidth - 2) delete statsChartScroll[index];
    else statsChartScroll[index] = element.scrollLeft;
  }, true);
}
