const $ = (id) => document.getElementById(id);
let dashboardAgents = [];
let dashboardRoles = [];
let dashboardTeams = [];
let dashboardResources = [];
// 各机器上报的全部 Skill 和 MCP，按名称合并；“从智能体能力发现”和上架弹窗用它
let dashboardCapabilities = [];
let activeResourceType = 'all';
let resourceSearchText = '';
let activeAgentRole = '全部';
let activeAgentView = 'roles';
let dashboardWorkflows = [];
let activeWorkflowStatus = '全部';
let teamMemberRoleFilter = '全部';
let selectedTeamAgentIds = new Set();
let selectedTeamWorkflowIds = new Set();
// 团队弹窗里正在编辑的资产，每项是类型、名称、地址、说明
let teamAssetDrafts = [];
let dashboardTasks = [];
let activeRequirementStatus = '全部';
// 需求看板的团队筛选：取值“全部”、某个团队的 id，或 NO_TEAM（未分配团队）
const NO_TEAM = '__none__';
let activeRequirementTeam = '全部';
let openRequirementMenuId = '';
let draggingTaskId = '';
let tokenRequest = null;
let tokenResolve = null;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);
}

function itemMarkup(icon, title, subtitle, pill, pillClass = '') {
  return `<div class="list-item"><div class="item-avatar">${escapeHtml(icon)}</div><div class="item-main"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(subtitle)}</span></div><span class="pill ${pillClass}">${escapeHtml(pill)}</span></div>`;
}

const tokenKey = 'liteflowToken';
let tokenValue = '';
try { tokenValue = localStorage.getItem(tokenKey) || ''; } catch {}

// 存储不可用时令牌只保留在内存中，本次页面仍然可用
function writeToken(value) {
  tokenValue = value;
  try { localStorage.setItem(tokenKey, value); } catch {}
}

// 服务端设置 API_TOKEN 后接口会返回 401：弹出令牌输入框，提交后自动重试原请求
function requestToken() {
  if (!tokenRequest) {
    $('tokenFormError').hidden = !tokenValue;
    $('tokenInput').value = '';
    $('tokenModal').classList.add('open');
    $('tokenModal').setAttribute('aria-hidden', 'false');
    $('tokenInput').focus();
    tokenRequest = new Promise(resolve => { tokenResolve = resolve; });
  }
  return tokenRequest;
}

$('tokenForm').addEventListener('submit', event => {
  event.preventDefault();
  const value = $('tokenInput').value.trim();
  if (!value) return;
  writeToken(value);
  $('tokenModal').classList.remove('open');
  $('tokenModal').setAttribute('aria-hidden', 'true');
  tokenRequest = null;
  tokenResolve(value);
});

async function apiFetch(path, options = {}) {
  for (;;) {
    const response = await fetch(path, tokenValue ? { ...options, headers: { ...options.headers, Authorization: `Bearer ${tokenValue}` } } : options);
    if (response.status !== 401) return response;
    await requestToken();
  }
}

async function fetchJson(path) {
  const response = await apiFetch(path);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

async function loadDashboard() {
  try {
    const [health, overview, agents, roles, tasks, resources, workflows, teams, capabilities] = await Promise.all([
      fetchJson('/api/health'), fetchJson('/api/overview'), fetchJson('/api/agents'),
      fetchJson('/api/roles'), fetchJson('/api/tasks'), fetchJson('/api/resources'), fetchJson('/api/workflows'),
      // 需求的所属团队要从这些团队里选，看板和需求弹窗都要用
      fetchJson('/api/teams'),
      // 公共资源页的“从智能体能力发现”和上架弹窗要用
      fetchJson('/api/capabilities')
    ]);

    $('serviceStatus').textContent = health.status === 'ok' ? '系统运行正常' : '系统异常';
    if ($('agentsCount')) $('agentsCount').textContent = overview.agents.count;
    if ($('rolesCount')) $('rolesCount').textContent = overview.roles.count;
    if ($('tasksCount')) $('tasksCount').textContent = overview.tasks.count;
    if ($('resourcesCount')) $('resourcesCount').textContent = overview.resources.count;
    if ($('workflowsCount')) $('workflowsCount').textContent = overview.workflows.count;

    dashboardRoles = roles;
    dashboardAgents = agents;
    dashboardWorkflows = workflows;
    dashboardTasks = tasks;
    dashboardTeams = teams;
    dashboardResources = resources;
    dashboardCapabilities = capabilities;
    if ($('agentCountLabel')) $('agentCountLabel').textContent = agents.length;
    if ($('agentsList')) $('agentsList').innerHTML = agents.length ? agents.map(agentMarkup).join('') : '<div class="empty">暂无智能体</div>';
    if ($('taskCountLabel')) $('taskCountLabel').textContent = tasks.length;
    if ($('tasksList')) $('tasksList').innerHTML = tasks.length ? tasks.map(task => itemMarkup('任务', task.title, task.assignee_name || task.role_name || '未分配', taskBadge(task).label, taskBadge(task).className)).join('') : '<div class="empty">暂无任务</div>';
    if ($('resourceCountLabel')) $('resourceCountLabel').textContent = resources.length;
    if ($('resourcesList')) $('resourcesList').innerHTML = resources.length ? resources.map(resourceOverviewMarkup).join('') : '<div class="empty">暂无公共资源</div>';
    if ($('workflowCountLabel')) $('workflowCountLabel').textContent = workflows.length;
    if ($('workflowsList')) $('workflowsList').innerHTML = workflows.length ? workflows.map(workflow => itemMarkup('流程', workflow.name, workflow.description || '未填写描述', workflow.status)).join('') : '<div class="empty">暂无工作流</div>';

    renderActivePage();
  } catch (error) {
    $('serviceStatus').textContent = '连接失败';
    document.querySelectorAll('.list-content').forEach(element => {
      element.innerHTML = `<div class="error-banner">数据加载失败：${escapeHtml(error.message)}</div>`;
    });
  }
}

function agentMarkup(agent) {
  const activeClass = agent.isActive ? 'active-dot' : 'inactive-dot';
  const activeLabel = agent.isActive ? '活跃' : '不活跃';
  const healthUrl = agent.healthUrl ? escapeHtml(agent.healthUrl) : '未配置探测地址';
  const checked = agent.last_health_check ? `<span class="health-detail">最近探测：${escapeHtml(agent.last_health_check)} · ${escapeHtml(agent.health_message)}</span>` : '<span class="health-detail">尚未探测</span>';
  return `<div class="list-item"><div class="item-avatar">${escapeHtml((agent.name || 'A').slice(0, 2).toUpperCase())}</div><div class="item-main"><strong><span class="${activeClass}"></span>${escapeHtml(agent.name)}</strong><span>${escapeHtml(agent.role_name || '未分配角色')} · ${healthUrl}</span>${checked}</div><span class="pill ${agent.status || 'offline'}">${escapeHtml(agent.status || 'offline')}</span><div class="agent-actions"><button class="agent-action health" data-health="${escapeHtml(agent.id)}">探测</button><button class="agent-action" data-edit="${escapeHtml(agent.id)}">编辑</button><button class="agent-action danger" data-delete="${escapeHtml(agent.id)}">删除</button></div></div>`;
}

function openAgentModal(agent = null) {
  $('agentModal').classList.add('open');
  $('agentModal').setAttribute('aria-hidden', 'false');
  $('agentModalTitle').textContent = agent ? '编辑智能体' : '新增智能体';
  $('agentId').value = agent?.id || '';
  $('agentName').value = agent?.name || '';
  $('agentDescription').value = agent?.description || '';
  $('agentStatus').value = agent?.status || 'offline';
  $('agentHealthUrl').value = agent?.healthUrl || '';
  $('agentProbeMethod').value = agent?.probeMethod || 'GET';
  $('agentExpectedStatus').value = agent?.expectedStatus || 200;
  $('agentProbeTimeout').value = agent?.probeTimeoutMs || 5000;
  $('agentProbeHeaders').value = agent?.probeHeaders && Object.keys(agent.probeHeaders).length ? JSON.stringify(agent.probeHeaders) : '';
  $('agentIsActive').checked = Boolean(agent?.isActive);
  // 角色可以选多个，勾上的就是这个智能体的全部角色
  const roleIds = agent?.roleIds || (agent?.roleId ? [agent.roleId] : []);
  $('agentRoles').innerHTML = dashboardRoles.length
    ? dashboardRoles.map(role => `<label><input type="checkbox" value="${escapeHtml(role.id)}"${roleIds.includes(role.id) ? ' checked' : ''}>${escapeHtml(role.name)}</label>`).join('')
    : '<span class="form-hint">还没有角色</span>';
  $('agentFormError').hidden = true;
}

function closeAgentModal() {
  $('agentModal').classList.remove('open');
  $('agentModal').setAttribute('aria-hidden', 'true');
}

$('closeAgentModal').addEventListener('click', closeAgentModal);
$('cancelAgentButton').addEventListener('click', closeAgentModal);

$('agentsList').addEventListener('click', async event => {
  const editId = event.target.dataset.edit;
  const deleteId = event.target.dataset.delete;
  const healthId = event.target.dataset.health;
  if (editId) openAgentModal(await fetchJson(`/api/agents/${encodeURIComponent(editId)}`));
  if (deleteId && confirm('确定删除这个智能体吗？')) {
    const response = await apiFetch(`/api/agents/${encodeURIComponent(deleteId)}`, { method: 'DELETE' });
    if (response.ok) await loadDashboard();
  }
  if (healthId) {
    const response = await apiFetch(`/api/agents/${encodeURIComponent(healthId)}/health`, { method: 'POST' });
    if (!response.ok) alert('健康探测失败');
    await loadDashboard();
  }
});

$('agentForm').addEventListener('submit', async event => {
  event.preventDefault();
  const id = $('agentId').value;
  let probeHeaders = {};
  try {
    const rawHeaders = $('agentProbeHeaders').value.trim();
    probeHeaders = rawHeaders ? JSON.parse(rawHeaders) : {};
  } catch {
    $('agentFormError').hidden = false;
    $('agentFormError').textContent = '请求头必须是有效的 JSON 对象';
    return;
  }
  const payload = {
    name: $('agentName').value.trim(),
    description: $('agentDescription').value.trim(),
    status: $('agentStatus').value,
    roleIds: [...$('agentRoles').querySelectorAll('input:checked')].map(input => input.value),
    healthUrl: $('agentHealthUrl').value.trim(),
    isActive: $('agentIsActive').checked,
    probeMethod: $('agentProbeMethod').value,
    probeHeaders,
    probeTimeoutMs: Number($('agentProbeTimeout').value),
    expectedStatus: Number($('agentExpectedStatus').value)
  };
  try {
    const response = await apiFetch(id ? `/api/agents/${encodeURIComponent(id)}` : '/api/agents', {
      method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    if (!response.ok) throw new Error((await response.json()).error || '保存失败');
    closeAgentModal();
    await loadDashboard();
  } catch (error) {
    $('agentFormError').hidden = false;
    $('agentFormError').textContent = error.message;
  }
});

// 智能体的全部角色名称；一个角色都没有时按“未分配角色”算
function agentRoleNames(agent) {
  if (agent.roleNames?.length) return agent.roleNames;
  return agent.role_name ? [agent.role_name] : ['未分配角色'];
}

// 担任多个角色的智能体会出现在它的每个角色的页签里
function renderRoleTabs() {
  const roleNames = ['全部', '未分配角色', '产品', '开发', '测试', '运维', '数据库工程师'];
  $('roleTabs').innerHTML = roleNames.map(roleName => {
    const count = roleName === '全部'
      ? dashboardAgents.length
      : dashboardAgents.filter(agent => agentRoleNames(agent).includes(roleName)).length;
    return `<button class="role-tab ${roleName === activeAgentRole ? 'active' : ''}" data-role="${escapeHtml(roleName)}">${escapeHtml(roleName)} <b>${count}</b></button>`;
  }).join('');
}

function renderAgentWorkspace() {
  const filtered = activeAgentRole === '全部'
    ? dashboardAgents
    : dashboardAgents.filter(agent => agentRoleNames(agent).includes(activeAgentRole));
  $('agentsWorkspace').innerHTML = filtered.length ? filtered.map(agent => {
    const token = agent.tokenUsage?.total ?? 0;
    const taskLabel = agent.currentTaskId ? '处理中' : '空闲';
    const skillsCount = agent.skills?.length ?? 0;
    const mcpCount = agent.mcpServers?.length ?? 0;
    return `<article class="agent-card" data-agent-id="${escapeHtml(agent.id)}"><div class="agent-card-head"><div class="item-avatar">${escapeHtml((agent.name || 'A').slice(0, 2).toUpperCase())}</div><div class="agent-card-name"><strong>${escapeHtml(agent.name)}</strong><span>${escapeHtml(agent.role_name || '未分配角色')}</span></div><span class="pill ${agent.status || 'offline'}">${escapeHtml(agent.status || 'offline')}</span></div><div class="agent-card-metrics"><div><span>当前任务</span><strong>${escapeHtml(taskLabel)}</strong></div><div><span>Token</span><strong>${token.toLocaleString()}</strong></div><div><span>Skills / MCP</span><strong>${skillsCount} / ${mcpCount}</strong></div></div></article>`;
  }).join('') : '<div class="empty">该角色暂无智能体</div>';
}

async function openAgentDetail(agentId) {
  const agent = await fetchJson(`/api/agents/${encodeURIComponent(agentId)}`);
  // 抽屉改显示智能体后，不再跟着刷新之前打开的资源详情
  resourceDetail = null;
  $('drawerEyebrow').textContent = 'AGENT DETAILS';
  $('agentDetailDrawer').classList.remove('wide');
  $('drawerTitle').textContent = agent.name;
  const token = agent.tokenUsage || { input: 0, output: 0 };
  const skills = agent.skills || [];
  const mcps = agent.mcpServers || [];
  const currentTask = agent.currentTask;
  $('drawerContent').innerHTML = `<section class="detail-section"><h3>基础信息</h3><div class="detail-grid"><div class="detail-field"><span>角色</span><strong>${escapeHtml(agent.role_name || '未分配')}</strong></div><div class="detail-field"><span>运行状态</span><strong>${escapeHtml(agent.status)}</strong></div><div class="detail-field"><span>健康状态</span><strong>${agent.isActive ? '活跃' : '不活跃'}</strong></div><div class="detail-field"><span>健康探测</span><strong>${escapeHtml(agent.health_message || '尚未探测')}</strong></div></div></section><section class="detail-section"><h3>当前处理任务</h3>${currentTask ? `<div class="task-block"><strong>${escapeHtml(currentTask.title)}</strong><br><span>${escapeHtml(currentTask.status)} · ${escapeHtml(currentTask.priority)}</span></div>` : '<div class="empty" style="padding:20px 0">暂无正在处理的任务</div>'}</section><section class="detail-section"><h3>Token 消耗</h3><div class="detail-grid"><div class="detail-field"><span>输入 Token</span><strong>${token.input.toLocaleString()}</strong></div><div class="detail-field"><span>输出 Token</span><strong>${token.output.toLocaleString()}</strong></div><div class="detail-field"><span>总计</span><strong>${token.total.toLocaleString()}</strong></div></div></section><section class="detail-section"><h3>Skills 列表</h3><div class="tag-list">${skills.length ? skills.map(skill => capabilityTagMarkup('skill', skill)).join('') : '<span class="empty" style="padding:8px 0">暂无 Skills</span>'}</div></section><section class="detail-section"><h3>MCP 列表</h3><div class="tag-list">${mcps.length ? mcps.map(mcp => capabilityTagMarkup('mcp', mcp)).join('') : '<span class="empty" style="padding:8px 0">暂无 MCP</span>'}</div></section><div class="drawer-actions"><button class="agent-action health" data-drawer-health="${escapeHtml(agent.id)}">健康探测</button><button class="agent-action" data-drawer-edit="${escapeHtml(agent.id)}">编辑智能体</button></div>`;
  $('agentDetailDrawer').classList.add('open');
  $('agentDetailDrawer').setAttribute('aria-hidden', 'false');
}

function closeAgentDetail() {
  $('agentDetailDrawer').classList.remove('open');
  $('agentDetailDrawer').setAttribute('aria-hidden', 'true');
}

function showMainSection(sectionId) {
  document.querySelectorAll('.nav-item').forEach(item => item.classList.toggle('active', item.getAttribute('href') === `#${sectionId}`));
  const isOverview = !['agents-page', 'workflows-page', 'requirements-page', 'resources-page', 'stats-page'].includes(sectionId);
  document.querySelector('#overview').hidden = !isOverview;
  $('agents-page').hidden = sectionId !== 'agents-page';
  $('workflows-page').hidden = sectionId !== 'workflows-page';
  $('requirements-page').hidden = sectionId !== 'requirements-page';
  $('resources-page').hidden = sectionId !== 'resources-page';
  $('stats-page').hidden = sectionId !== 'stats-page';
  const pageTitles = {
    overview: '智能体组织中心',
    'agents-page': '智能体组织',
    'workflows-page': '工作流程',
    'requirements-page': '需求迭代看板',
    'resources-page': '公共资源',
    'stats-page': '数据统计'
  };
  $('pageTitle').textContent = pageTitles[sectionId] || '智能体组织中心';
  // 四个页面的“新增”按钮都放在共用的顶栏里，只在自己那一页显示；需求迭代页还有“流转设置”
  $('addRequirementButton').hidden = sectionId !== 'requirements-page';
  $('flowRulesButton').hidden = sectionId !== 'requirements-page';
  $('addAgentPageButton').hidden = sectionId !== 'agents-page';
  $('addWorkflowButton').hidden = sectionId !== 'workflows-page';
  $('addResourceButton').hidden = sectionId !== 'resources-page';
  renderActivePage();
  // 按钮在顶栏里：切换页面后回到顶部，避免带着别的页面的滚动位置过来，把顶栏留在可视区域之外
  window.scrollTo(0, 0);
}

function renderActivePage() {
  if (!$('agents-page').hidden) {
    renderRoleTabs();
    renderAgentWorkspace();
    if (activeAgentView === 'teams') loadTeams().catch(error => alert(error.message));
  }
  if (!$('workflows-page').hidden) {
    renderWorkflowTabs();
    renderWorkflowsWorkspace();
  }
  if (!$('requirements-page').hidden && !draggingTaskId) renderRequirementsWorkspace();
  if (!$('resources-page').hidden) renderResourcesPage();
  // 统计页：团队筛选项和需求上的团队名跟着团队列表走；数据每分钟重新取一次（进行中的需求，时间一直在变），取的时候不打断页面
  if (!$('stats-page').hidden) {
    syncStatsTeamSelect();
    syncStatsTeams();
    showStatsPage();
  }
}

document.querySelectorAll('.nav-item').forEach(item => {
  item.addEventListener('click', event => {
    event.preventDefault();
    const sectionId = item.getAttribute('href').slice(1);
    history.replaceState(null, '', `#${sectionId}`);
    showMainSection(sectionId);
  });
});

$('roleTabs').addEventListener('click', event => {
  const button = event.target.closest('[data-role]');
  if (!button) return;
  activeAgentRole = button.dataset.role;
  renderRoleTabs();
  renderAgentWorkspace();
});

$('agentsWorkspace').addEventListener('click', event => {
  const card = event.target.closest('[data-agent-id]');
  if (card) openAgentDetail(card.dataset.agentId).catch(error => alert(error.message));
});

$('closeDrawer').addEventListener('click', closeAgentDetail);
$('addAgentPageButton').addEventListener('click', () => openAgentModal());
$('addWorkflowButton').addEventListener('click', openWorkflowModal);
$('closeWorkflowModal').addEventListener('click', closeWorkflowModal);
$('cancelWorkflowButton').addEventListener('click', closeWorkflowModal);
$('resetWorkflowNodes').addEventListener('click', () => {
  workflowEditorNodes = [...fullRequirementNodes];
  renderWorkflowNodeEditor();
});

$('drawerContent').addEventListener('click', async event => {
  const healthId = event.target.dataset.drawerHealth;
  const editId = event.target.dataset.drawerEdit;
  // 智能体详情里技能或 MCP 旁边的“上架”
  if (event.target.dataset.promoteType) {
    openResourceModal(null, { type: event.target.dataset.promoteType, name: event.target.dataset.promoteName });
    return;
  }
  await handleResourceDrawerAction(event);
  if (healthId) {
    const response = await apiFetch(`/api/agents/${encodeURIComponent(healthId)}/health`, { method: 'POST' });
    const result = await response.json();
    if (!response.ok) alert(result.error || '健康探测失败');
    await loadDashboard();
    await openAgentDetail(healthId);
  }
  if (editId) {
    closeAgentDetail();
    openAgentModal(await fetchJson(`/api/agents/${encodeURIComponent(editId)}`));
  }
});

window.addEventListener('hashchange', () => {
  const hash = location.hash.slice(1);
  if (hash === 'agents-page' || hash === 'workflows-page' || hash === 'requirements-page' || hash === 'resources-page' || hash === 'stats-page') showMainSection(hash);
  if (hash === 'overview') showMainSection('overview');
});

const initialHash = location.hash.slice(1);
if (initialHash === 'agents-page' || initialHash === 'workflows-page' || initialHash === 'requirements-page' || initialHash === 'resources-page' || initialHash === 'stats-page') showMainSection(initialHash);

// 公共资源页、需求流转和数据统计页的事件监听定义在各自的文件里，这里各页面的状态和工具函数都已就绪
setupResourcesPage();
setupFlow();
setupStatsPage();

loadDashboard();
setInterval(loadDashboard, 15000);
// 流转规则单独取：看板上的状态和按钮要用它。取到后把当前页面重画一次
loadFlowRules().then(() => renderActivePage());

function renderWorkflowTabs() {
  const statuses = ['全部', 'draft', 'active', 'paused', 'archived'];
  $('workflowStatusTabs').innerHTML = statuses.map(status => {
    const count = status === '全部' ? dashboardWorkflows.length : dashboardWorkflows.filter(workflow => workflow.status === status).length;
    const label = status === '全部' ? '全部' : status;
    return `<button class="role-tab ${status === activeWorkflowStatus ? 'active' : ''}" data-workflow-status="${escapeHtml(status)}">${escapeHtml(label)} <b>${count}</b></button>`;
  }).join('');
}

function renderWorkflowsWorkspace() {
  const filtered = activeWorkflowStatus === '全部' ? dashboardWorkflows : dashboardWorkflows.filter(workflow => workflow.status === activeWorkflowStatus);
  $('workflowsWorkspace').innerHTML = filtered.length ? filtered.map(workflow => `
    <article class="workflow-card workflow-card-large">
      <div class="workflow-card-head"><div class="workflow-card-title"><strong>${escapeHtml(workflow.name)}</strong><span>${escapeHtml(workflow.id)}</span></div><span class="pill ${workflow.status}">${escapeHtml(workflow.status)}</span></div>
      <p class="workflow-description">${escapeHtml(workflow.description || '暂无工作流描述')}</p>
      ${workflowFlowMarkup(workflow)}
      <div class="workflow-actions"><button class="agent-action danger" data-workflow-delete="${escapeHtml(workflow.id)}">删除</button></div>
    </article>`).join('') : '<div class="empty">暂无工作流程</div>';
}

$('workflowStatusTabs').addEventListener('click', event => {
  const button = event.target.closest('[data-workflow-status]');
  if (!button) return;
  activeWorkflowStatus = button.dataset.workflowStatus;
  renderWorkflowTabs();
  renderWorkflowsWorkspace();
});

$('workflowsWorkspace').addEventListener('click', async event => {
  const deleteId = event.target.dataset.workflowDelete;

  if (deleteId) {
    if (!confirm('确定删除这个工作流吗？')) return;
    const response = await apiFetch(`/api/workflows/${encodeURIComponent(deleteId)}`, { method: 'DELETE' });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      alert(result.error || '工作流删除失败');
      return;
    }
    await loadDashboard();
    renderWorkflowTabs();
    renderWorkflowsWorkspace();
  }
});

// 工作流的节点只能从需求的阶段里挑选
const fullRequirementNodes = [...REQUIREMENT_STAGES];
let workflowEditorNodes = [...fullRequirementNodes];

function renderWorkflowNodeEditor() {
  $('workflowNodeEditor').innerHTML = workflowEditorNodes.length ? workflowEditorNodes.map((name, index) => `
    <div class="workflow-node-row" data-node-index="${index}">
      <span class="workflow-node-order">${index + 1}</span>
      <span class="workflow-node-name">${escapeHtml(name)}</span>
      <div class="workflow-node-actions">
        <button type="button" data-node-up="${index}" title="上移">↑</button>
        <button type="button" data-node-down="${index}" title="下移">↓</button>
        <button type="button" data-node-delete="${index}" title="删除">×</button>
      </div>
    </div>`).join('') : '<div class="empty">请至少保留一个流程节点</div>';
}

function openWorkflowModal() {
  workflowEditorNodes = [...fullRequirementNodes];
  $('workflowName').value = '';
  $('workflowDescription').value = '';
  $('workflowStatus').value = 'draft';
  $('workflowFormError').hidden = true;
  renderWorkflowNodeEditor();
  $('workflowModal').classList.add('open');
  $('workflowModal').setAttribute('aria-hidden', 'false');
}

function closeWorkflowModal() {
  $('workflowModal').classList.remove('open');
  $('workflowModal').setAttribute('aria-hidden', 'true');
}

$('workflowNodeEditor').addEventListener('click', event => {
  const upIndex = event.target.dataset.nodeUp;
  const downIndex = event.target.dataset.nodeDown;
  const deleteIndex = event.target.dataset.nodeDelete;

  if (upIndex !== undefined) {
    const index = Number(upIndex);
    if (index > 0) [workflowEditorNodes[index - 1], workflowEditorNodes[index]] = [workflowEditorNodes[index], workflowEditorNodes[index - 1]];
  }
  if (downIndex !== undefined) {
    const index = Number(downIndex);
    if (index < workflowEditorNodes.length - 1) [workflowEditorNodes[index], workflowEditorNodes[index + 1]] = [workflowEditorNodes[index + 1], workflowEditorNodes[index]];
  }
  if (deleteIndex !== undefined) workflowEditorNodes.splice(Number(deleteIndex), 1);
  if (upIndex !== undefined || downIndex !== undefined || deleteIndex !== undefined) renderWorkflowNodeEditor();
});

$('workflowForm').addEventListener('submit', async event => {
  event.preventDefault();
  const workflowName = $('workflowName').value.trim();
  if (!workflowName) {
    $('workflowFormError').hidden = false;
    $('workflowFormError').textContent = '请输入工作流名称';
    return;
  }
  if (!workflowEditorNodes.length) {
    $('workflowFormError').hidden = false;
    $('workflowFormError').textContent = '请至少保留一个流程节点';
    return;
  }

  const submitButton = event.submitter;
  if (submitButton) submitButton.disabled = true;
  const payload = {
    name: workflowName,
    description: $('workflowDescription').value.trim(),
    status: $('workflowStatus').value,
    definition: workflowEditorNodes.map((type, index) => ({ id: `step_${index + 1}`, type, resourceIds: [], next: index < workflowEditorNodes.length - 1 ? [`step_${index + 2}`] : [] }))
  };

  try {
    const response = await apiFetch('/api/workflows', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (!response.ok) throw new Error((await response.json()).error || '工作流保存失败');
    closeWorkflowModal();
    await loadDashboard();
    renderWorkflowTabs();
    renderWorkflowsWorkspace();
  } catch (error) {
    $('workflowFormError').hidden = false;
    $('workflowFormError').textContent = error.message;
  } finally {
    if (submitButton) submitButton.disabled = false;
  }
});

function workflowFlowMarkup(workflow) {
  const steps = workflow.definition || [];
  if (!steps.length) return '<div class="empty">暂无流程节点</div>';
  return `<div class="mini-workflow-flow">${steps.map((step, index) => `
    <div class="mini-flow-node ${index === 0 ? 'first' : ''} ${index === steps.length - 1 ? 'last' : ''}">
      <span>${index + 1}</span>
      <strong>${escapeHtml(step.type)}</strong>
    </div>
    ${index < steps.length - 1 ? '<span class="mini-flow-arrow"></span>' : ''}`).join('')}</div>`;
}

async function loadTeams() {
  dashboardTeams = await fetchJson('/api/teams');
  renderTeamsWorkspace();
}

// 卡片上的一项资产：类型在前，名称在后；只有 http/https 的地址做成链接，SSH 的仓库地址等照原样显示文字
function teamAssetChip(asset) {
  const name = String(asset?.name || '');
  const address = String(asset?.url || '');
  const label = /^https?:\/\//i.test(address)
    ? `<a href="${escapeHtml(address)}" target="_blank" rel="noopener noreferrer">${escapeHtml(name)}</a>`
    : escapeHtml(name);
  return `<span class="team-member-chip team-asset-chip">${asset?.type ? `<em>${escapeHtml(asset.type)}</em>` : ''}${label}</span>`;
}

// 卡片上最多列出这么多项资产，其余的只显示数量
const TEAM_ASSET_PREVIEW = 6;

function renderTeamsWorkspace() {
  $('teamsWorkspace').innerHTML = dashboardTeams.length ? dashboardTeams.map(team => {
    const members = team.members || [];
    const workflows = team.workflows || [];
    const assets = Array.isArray(team.assets) ? team.assets : [];
    return `<article class="team-card">
      <div class="team-card-head"><div><strong>${escapeHtml(team.name)}</strong><span>${escapeHtml(team.status)}</span></div><span class="pill ${team.status}">${members.length} 人</span></div>
      <p class="team-description">${escapeHtml(team.description || '暂无团队描述')}</p>
      <div class="team-assets"><span>团队资产</span>${assets.length ? assets.slice(0, TEAM_ASSET_PREVIEW).map(teamAssetChip).join('') + (assets.length > TEAM_ASSET_PREVIEW ? `<span class="team-member-chip">还有 ${assets.length - TEAM_ASSET_PREVIEW} 项</span>` : '') : '<span class="team-card-empty">暂无资产</span>'}</div>
      <div class="team-members">${members.length ? members.map(member => `<span class="team-member-chip">${escapeHtml(member.name)} · ${escapeHtml(member.role_name || '未分配角色')}</span>`).join('') : '<span class="team-card-empty">暂无成员</span>'}</div>
      <div class="team-workflows"><span>绑定流程</span>${workflows.length ? workflows.map(workflow => `<span class="team-member-chip">${escapeHtml(workflow.name)}</span>`).join('') : '<span class="team-card-empty">未绑定流程</span>'}</div>
      <div class="team-card-actions"><button class="agent-action" data-team-edit="${escapeHtml(team.id)}">编辑</button><button class="agent-action danger" data-team-delete="${escapeHtml(team.id)}">解散团队</button></div>
    </article>`;
  }).join('') : '<div class="empty">暂无团队</div>';
}

function renderTeamMemberList() {
  const roleNames = [...dashboardRoles.map(role => role.name), '未分配角色'];
  const groups = roleNames.map(roleName => {
    const members = dashboardAgents.filter(agent => agentRoleNames(agent).includes(roleName));
    if (!members.length) return `<div class="team-role-group"><div class="team-role-title">${escapeHtml(roleName)}</div><span class="empty">暂无智能体</span></div>`;
    return `<div class="team-role-group"><div class="team-role-title">${escapeHtml(roleName)}</div><div class="team-role-members">${members.map(agent => {
      const checked = selectedTeamAgentIds.has(agent.id) ? 'checked' : '';
      return `<label class="team-member-option"><input type="checkbox" value="${escapeHtml(agent.id)}" ${checked}><span>${escapeHtml(agent.name)}</span></label>`;
    }).join('')}</div></div>`;
  }).join('');
  $('teamMemberList').innerHTML = groups;
  if ($('teamRoleFilter')) $('teamRoleFilter').hidden = true;
  $('teamSelectedCount').textContent = `已选择 ${selectedTeamAgentIds.size} 人`;
}

function renderTeamWorkflowList() {
  const select = $('teamWorkflowSelect');
  if (!select) return;
  const options = dashboardWorkflows.map(workflow =>
    `<option value="${escapeHtml(workflow.id)}">${escapeHtml(workflow.name)}</option>`
  ).join('');
  select.innerHTML = '<option value="">请选择流程</option>' + options;
  const workflowId = selectedTeamWorkflowIds.values().next().value || '';
  select.value = workflowId;
}

$('teamWorkflowSelect').addEventListener('change', event => {
  selectedTeamWorkflowIds = new Set(event.target.value ? [event.target.value] : []);
});

const TEAM_ASSET_FIELDS = ['type', 'name', 'url', 'description'];
const MAX_TEAM_ASSETS = 50;

function renderTeamAssetEditor() {
  $('teamAssetList').innerHTML = teamAssetDrafts.length ? teamAssetDrafts.map((asset, index) => `
    <div class="team-asset-row" data-asset-index="${index}">
      <div class="team-asset-main">
        <label>类型<input data-asset-field="type" list="teamAssetTypes" maxlength="30" placeholder="选择或输入" value="${escapeHtml(asset.type)}"></label>
        <label>名称<input data-asset-field="name" maxlength="100" placeholder="例如：产品资料库" value="${escapeHtml(asset.name)}"></label>
        <label>地址（选填）<input data-asset-field="url" maxlength="500" placeholder="https://..." value="${escapeHtml(asset.url)}"></label>
      </div>
      <button type="button" class="team-asset-remove" data-asset-remove="${index}" title="删除这项资产">×</button>
      <label class="team-asset-note">说明（选填）<input data-asset-field="description" maxlength="500" placeholder="这项资产是做什么的、需要权限时找谁" value="${escapeHtml(asset.description)}"></label>
    </div>`).join('') : '<p class="team-asset-empty">还没有添加资产</p>';
}

// 把输入框里正在填的内容收回 teamAssetDrafts。重画编辑区之前必须调用，否则已经填的会丢
function syncTeamAssetDrafts() {
  for (const row of $('teamAssetList').querySelectorAll('[data-asset-index]')) {
    const asset = teamAssetDrafts[Number(row.dataset.assetIndex)];
    if (!asset) continue;
    for (const input of row.querySelectorAll('[data-asset-field]')) asset[input.dataset.assetField] = input.value.trim();
  }
}

// 保存时用：去掉全是空白的行。有填错的地方时返回原因
function collectTeamAssets() {
  syncTeamAssetDrafts();
  const assets = teamAssetDrafts.filter(asset => TEAM_ASSET_FIELDS.some(field => asset[field]));
  for (const [index, asset] of assets.entries()) {
    if (!asset.name) return { assets: [], error: `第 ${index + 1} 项资产还没有填名称` };
  }
  return { assets: assets.map(asset => Object.fromEntries(TEAM_ASSET_FIELDS.map(field => [field, asset[field]]))), error: '' };
}

function showTeamFormError(message) {
  $('teamFormError').hidden = false;
  $('teamFormError').textContent = message;
}

$('addTeamAssetButton').addEventListener('click', () => {
  syncTeamAssetDrafts();
  if (teamAssetDrafts.length >= MAX_TEAM_ASSETS) return showTeamFormError(`一个团队最多登记 ${MAX_TEAM_ASSETS} 项资产`);
  teamAssetDrafts.push({ type: '', name: '', url: '', description: '' });
  renderTeamAssetEditor();
  $('teamAssetList').querySelector(`[data-asset-index="${teamAssetDrafts.length - 1}"] [data-asset-field="type"]`)?.focus();
});

$('teamAssetList').addEventListener('click', event => {
  const removeIndex = event.target.dataset.assetRemove;
  if (removeIndex === undefined) return;
  syncTeamAssetDrafts();
  teamAssetDrafts.splice(Number(removeIndex), 1);
  renderTeamAssetEditor();
});

function openTeamModal(team = null) {
  $('teamModalTitle').textContent = team ? '编辑团队' : '新增团队';
  $('teamId').value = team?.id || '';
  $('teamName').value = team?.name || '';
  $('teamDescription').value = team?.description || '';
  $('teamStatus').value = team?.status || 'active';
  $('teamFormError').hidden = true;
  teamMemberRoleFilter = '全部';
  selectedTeamAgentIds = new Set(team?.agentIds || team?.members?.map(member => member.id) || []);
  selectedTeamWorkflowIds = new Set(team?.workflowIds || team?.workflows?.map(workflow => workflow.id) || []);
  teamAssetDrafts = (Array.isArray(team?.assets) ? team.assets : []).map(asset => ({ type: '', name: '', url: '', description: '', ...asset }));
  renderTeamAssetEditor();
  renderTeamMemberList();
  renderTeamWorkflowList();
  $('teamModal').classList.add('open');
  $('teamModal').setAttribute('aria-hidden', 'false');
}

function closeTeamModal() {
  $('teamModal').classList.remove('open');
  $('teamModal').setAttribute('aria-hidden', 'true');
}

$('agentViewTabs').addEventListener('click', event => {
  const button = event.target.closest('[data-agent-view]');
  if (!button) return;
  activeAgentView = button.dataset.agentView;
  document.querySelectorAll('[data-agent-view]').forEach(tab => tab.classList.toggle('active', tab === button));
  $('roleView').hidden = activeAgentView !== 'roles';
  $('teamView').hidden = activeAgentView !== 'teams';
  if (activeAgentView === 'teams') loadTeams().catch(error => alert(error.message));
});

$('addTeamButton').addEventListener('click', () => openTeamModal());
$('closeTeamModal').addEventListener('click', closeTeamModal);
$('cancelTeamButton').addEventListener('click', closeTeamModal);

$('teamRoleFilter').addEventListener('click', event => {
  const button = event.target.closest('[data-team-role]');
  if (!button) return;
  teamMemberRoleFilter = button.dataset.teamRole;
  renderTeamMemberList();
  for (const input of $('teamMemberList').querySelectorAll('input[type="checkbox"]')) {
    input.checked = selectedTeamAgentIds.has(input.value);
  }
  $('teamSelectedCount').textContent = `已选择 ${selectedTeamAgentIds.size} 人`;
});

$('teamMemberList').addEventListener('change', event => {
  if (event.target.matches('input[type="checkbox"]')) {
    if (event.target.checked) selectedTeamAgentIds.add(event.target.value);
    else selectedTeamAgentIds.delete(event.target.value);
  }
  $('teamSelectedCount').textContent = `已选择 ${selectedTeamAgentIds.size} 人`;
});

$('teamForm').addEventListener('submit', async event => {
  event.preventDefault();
  const teamId = $('teamId').value;
  const collected = collectTeamAssets();
  if (collected.error) return showTeamFormError(collected.error);
  const payload = {
    name: $('teamName').value.trim(),
    description: $('teamDescription').value.trim(),
    status: $('teamStatus').value,
    agentIds: Array.from(selectedTeamAgentIds),
    workflowIds: Array.from(selectedTeamWorkflowIds),
    assets: collected.assets
  };
  if (!payload.name) return showTeamFormError('请输入团队名称');
  try {
    const response = await apiFetch(teamId ? `/api/teams/${encodeURIComponent(teamId)}` : '/api/teams', {
      method: teamId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!response.ok) throw new Error((await response.json()).error || '团队保存失败');
    closeTeamModal();
    await loadTeams();
  } catch (error) {
    showTeamFormError(error.message);
  }
});

$('teamsWorkspace').addEventListener('click', async event => {
  const editId = event.target.dataset.teamEdit;
  const deleteId = event.target.dataset.teamDelete;
  if (editId) {
    const team = await fetchJson(`/api/teams/${encodeURIComponent(editId)}`);
    openTeamModal(team);
    return;
  }
  if (!deleteId || !confirm('确定解散这个团队吗？')) return;
  const response = await apiFetch(`/api/teams/${encodeURIComponent(deleteId)}`, { method: 'DELETE' });
  if (!response.ok) alert('团队解散失败');
  await loadTeams();
});

function getRequirementStage(task) {
  const payloadStage = task.payload?.stage;
  if (REQUIREMENT_STAGES.includes(payloadStage)) return payloadStage;
  return REQUIREMENT_STAGES.find(stage => task.description === stage || task.title?.includes(stage)) || '需求登记';
}

// 需求的下一个阶段；已是最后一个阶段时返回空字符串
function nextStageOf(task) {
  const index = REQUIREMENT_STAGES.indexOf(getRequirementStage(task));
  return index >= 0 && index < REQUIREMENT_STAGES.length - 1 ? REQUIREMENT_STAGES[index + 1] : '';
}

// 任务的执行状态。cancelled 沿用页面的含义：已挂起
const TASK_STATUS_LABELS = { pending: '待处理', assigned: '待执行', running: '执行中', completed: '已完成', failed: '执行失败', cancelled: '已挂起' };
const RESULT_STATUS_LABELS = { completed: '已完成', failed: '执行失败', aborted: '已中止' };

function taskStatusLabel(status) {
  return TASK_STATUS_LABELS[status] || status || 'pending';
}

// 卡片和概览里显示的状态：智能体自己报告“未完成”时优先显示它，其余按任务状态
function taskBadge(task) {
  return task.result?.incomplete === true
    ? { label: '未完成', className: 'failed' }
    : { label: taskStatusLabel(task.status), className: task.status || 'pending' };
}

function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(Number(ms) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分`;
}

// 保存需求时的状态：指派即下发。待处理、待执行按有没有负责人决定；执行中改派则重新排队；其余状态保持不变
function statusForAssignee(task, assignee) {
  const status = task?.status || 'pending';
  if (status === 'pending' || status === 'assigned') return assignee ? 'assigned' : 'pending';
  if (status === 'running' && assignee !== (task.assigneeAgentId || task.assignee_agent_id || '')) return 'assigned';
  return status;
}

// 需求弹窗里的执行结果区块：没有结果时隐藏
function renderRequirementResult(task) {
  const section = $('requirementResult');
  const result = task?.result;
  if (!result || typeof result !== 'object') {
    section.hidden = true;
    section.innerHTML = '';
    return;
  }
  // 智能体自己报告“未完成”时，即使进程正常退出也按未完成显示；它按要求写在第一行的结果行不在页面上重复显示
  const incomplete = result.incomplete === true;
  const label = incomplete ? '未完成' : RESULT_STATUS_LABELS[result.status] || taskStatusLabel(task.status);
  const when = result.startedAt && !Number.isNaN(Date.parse(result.startedAt)) ? new Date(result.startedAt).toLocaleString('zh-CN', { hour12: false }) : '';
  const meta = [result.executorName || result.executor, result.hostname, when, Number.isFinite(result.durationMs) ? `用时 ${formatDuration(result.durationMs)}` : ''].filter(Boolean).join(' · ');
  const text = result.error || result.note ? `${result.error || ''}${result.error && result.note ? '\n' : ''}${result.note || ''}` : (result.summary || '');
  const summary = text.replace(/^\s*【结果】\s*(未完成|完成)[ \t]*\r?\n?/, '');
  const output = typeof result.output === 'string' ? result.output : '';
  // 不执行的阶段里看到的是上一个阶段的结果：要重做就把卡片拖回那个阶段，所以这里不给“重新执行”
  const stageRule = flowRuleOf(getRequirementStage(task));
  const rerun = (!stageRule || stageRule.kind === 'execute' || stageRule.kind === 'confirm') && (task.assigneeAgentId || task.assignee_agent_id) ? (task.status !== 'assigned' && task.status !== 'cancelled') : false;
  section.innerHTML = `<div class="requirement-result-head"><span>执行结果</span><span class="pill ${escapeHtml(result.status || 'failed')}">${escapeHtml(label)}</span><span>${escapeHtml(meta)}</span></div>${summary ? `<div class="requirement-result-summary">${escapeHtml(summary)}</div>` : ''}${output.trim() ? `<details><summary>完整输出（${result.truncated ? '只保留开头和结尾' : '未截断'}）</summary><pre>${escapeHtml(output)}</pre></details>` : ''}${rerun ? '<div><button type="button" id="rerunRequirementButton" class="secondary-button">重新执行</button></div>' : ''}`;
  section.hidden = false;
}

// 重新执行：清掉上次结果，重新排队，由负责人所在的机器再领一次
async function rerunRequirement() {
  const task = dashboardTasks.find(item => item.id === $('requirementId').value);
  if (!task) return;
  const response = await apiFetch(`/api/tasks/${encodeURIComponent(task.id)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'assigned', result: null })
  });
  if (!response.ok) {
    alert((await response.json().catch(() => ({}))).error || '下发失败');
    return;
  }
  closeRequirementModal();
  await loadDashboard();
}

$('requirementResult').addEventListener('click', event => {
  if (event.target.closest('#rerunRequirementButton')) rerunRequirement();
});

// 流转到下一阶段：只更新阶段，描述、优先级、状态等保持不变
// 推进需求：卡片上的“开始”“通过”“下一阶段”和菜单里的“流转”都走这里。
// 由主服务按流转规则进入下一阶段，并安排下一个阶段的负责人
function advanceStage(task) {
  return runFlowAction(task.id, { action: 'advance' });
}

// 需求所属的团队记在 payload.teamId 里；团队被删除后按“未分配团队”处理
function teamOf(task) {
  return dashboardTeams.find(team => team.id === task.payload?.teamId) || null;
}

function inActiveRequirementTeam(task) {
  if (activeRequirementTeam === '全部') return true;
  if (activeRequirementTeam === NO_TEAM) return !teamOf(task);
  return task.payload?.teamId === activeRequirementTeam;
}

function renderRequirementsWorkspace() {
  const stages = REQUIREMENT_STAGES;
  // 团队下拉里每个选项后面是需求总数（所有阶段）；选中的团队已被删除时回到“全部”
  if ($('requirementTeamFilter')) {
    if (activeRequirementTeam !== '全部' && activeRequirementTeam !== NO_TEAM && !dashboardTeams.some(team => team.id === activeRequirementTeam)) activeRequirementTeam = '全部';
    const teamOptions = [
      { id: '全部', name: '全部', count: dashboardTasks.length },
      ...dashboardTeams.map(team => ({ id: team.id, name: team.name, count: dashboardTasks.filter(task => task.payload?.teamId === team.id).length })),
      { id: NO_TEAM, name: '未分配团队', count: dashboardTasks.filter(task => !teamOf(task)).length }
    ];
    $('requirementTeamFilter').hidden = !dashboardTeams.length;
    $('requirementTeamFilterSelect').innerHTML = teamOptions.map(option => `<option value="${escapeHtml(option.id)}">${escapeHtml(option.name)}（${option.count}）</option>`).join('');
    $('requirementTeamFilterSelect').value = activeRequirementTeam;
  }
  // 阶段页签和各列只统计团队下拉选中的需求
  const teamTasks = dashboardTasks.filter(inActiveRequirementTeam);
  if ($('requirementStatusTabs')) {
    $('requirementStatusTabs').innerHTML = ['全部', ...stages].map(stage => {
      const count = stage === '全部' ? teamTasks.length : teamTasks.filter(task => getRequirementStage(task) === stage).length;
      return `<button class="role-tab ${stage === activeRequirementStatus ? 'active' : ''}" data-requirement-status="${escapeHtml(stage)}">${escapeHtml(stage)} <b>${count}</b></button>`;
    }).join('');
  }
  if (!$('requirementsWorkspace')) return;
  const visibleStages = activeRequirementStatus === '全部' ? stages : stages.filter(stage => stage === activeRequirementStatus);
  $('requirementsWorkspace').innerHTML = visibleStages.map(stage => {
    const tasks = teamTasks.filter(task => getRequirementStage(task) === stage);
    return `<section class="agile-column" data-stage="${escapeHtml(stage)}">
      <div class="agile-column-header"><div><strong>${escapeHtml(stage)}</strong><span>${tasks.length} 项需求</span></div>${stage === '需求登记' ? '<button class="agile-add-card" data-add-stage="需求登记" title="在需求登记新增需求">＋</button>' : ''}</div>
      <div class="agile-card-list" data-drop-stage="${escapeHtml(stage)}">
        ${tasks.length ? tasks.map(task => {
          const stageIndex = stages.indexOf(stage);
          const nextStage = stageIndex >= 0 && stageIndex < stages.length - 1 ? stages[stageIndex + 1] : '';
          const stageClass = `stage-color-${stageIndex + 1}`;
          const team = teamOf(task);
          // 状态和推进按钮按这个阶段的流转规则来：要人点的阶段显示“开始”“通过”，执行中的需求不能流转
          const badge = requirementBadge(task);
          const action = requirementAction(task);
          return `<article class="agile-card ${stageClass}" draggable="true" data-task-id="${escapeHtml(task.id)}">
            <button class="agile-card-menu-button" data-card-menu="${escapeHtml(task.id)}" title="操作">⋯</button>
            <div class="agile-card-menu ${openRequirementMenuId === task.id ? 'open' : ''}" data-card-menu-panel="${escapeHtml(task.id)}">
              <button data-transfer-task="${escapeHtml(task.id)}" ${nextStage ? `title="流转到${escapeHtml(nextStage)}"` : 'disabled title="已是最后一个阶段"'}>流转</button>
              <button data-suspend-task="${escapeHtml(task.id)}">${task.status === 'cancelled' ? '解除挂起' : '挂起'}</button>
            </div>
            <strong class="agile-card-title" title="${escapeHtml(task.title)}">${escapeHtml(task.title)}</strong>
            <div class="agile-card-footer"><span class="agile-card-agent-label">跟进智能体</span><span class="agile-assignee" title="${escapeHtml(task.assignee_name || '未分配')}">${escapeHtml(task.assignee_name || '未分配')}</span></div>
            <div class="agile-card-foot">
              <span class="agile-status ${escapeHtml(badge.className)}" title="${escapeHtml(badge.title || badge.label)}">${escapeHtml(badge.label)}</span>
              ${team ? `<span class="agile-team" title="所属团队：${escapeHtml(team.name)}">${escapeHtml(team.name)}</span>` : ''}
              ${action ? `<button class="agile-next-button" data-flow-advance="1" title="${escapeHtml(action.title || action.label)}">${escapeHtml(action.label)}</button>` : ''}
            </div>
          </article>`;
        }).join('') : '<div class="agile-empty">拖拽需求到此列</div>'}
      </div>
    </section>`;
  }).join('');
}

$('requirementStatusTabs').addEventListener('click', event => {
  const button = event.target.closest('[data-requirement-status]');
  if (!button) return;
  activeRequirementStatus = button.dataset.requirementStatus;
  renderRequirementsWorkspace();
});

$('requirementTeamFilterSelect').addEventListener('change', event => {
  activeRequirementTeam = event.target.value;
  renderRequirementsWorkspace();
});

// 负责人选项：选了团队就只列该团队的成员，没选团队列全部智能体；
// 当前负责人不在列表里时保留并标注，不会因为换了团队被悄悄清掉
function requirementAssigneeOptions(teamId, currentAssigneeId) {
  const option = (agent, note = '') => `<option value="${escapeHtml(agent.id)}">${escapeHtml(agent.name)} · ${escapeHtml(agent.role_name || '未分配角色')}${agent.metadata?.canExecute ? ' · 可执行' : ''}${note}</option>`;
  const team = dashboardTeams.find(item => item.id === teamId);
  const candidates = team ? dashboardAgents.filter(agent => team.agentIds.includes(agent.id)) : dashboardAgents;
  const kept = currentAssigneeId && !candidates.some(agent => agent.id === currentAssigneeId)
    ? dashboardAgents.filter(agent => agent.id === currentAssigneeId).map(agent => option(agent, team ? '（不在该团队）' : ''))
    : [];
  return '<option value="">未分配</option>' + kept.join('') + candidates.map(agent => option(agent)).join('');
}

// 负责人一栏上一次预选的结果：换团队时，只有用户没有改成别人，才跟着换成新的预选
let requirementPredictedAgentId = '';

function openRequirementModal(stage = '需求登记', task = null) {
  $('requirementModalTitle').textContent = task ? '编辑需求' : '新增需求';
  $('requirementId').value = task?.id || '';
  $('requirementTitle').value = task?.title || '';
  $('requirementDescription').value = task && task.description !== getRequirementStage(task) ? task.description || '' : '';
  $('requirementPriority').value = task?.priority || 'normal';
  $('requirementStage').innerHTML = REQUIREMENT_STAGES.map(item => `<option value="${escapeHtml(item)}">${escapeHtml(item)}</option>`).join('');
  $('requirementStage').value = task ? getRequirementStage(task) : stage;
  $('requirementTeam').innerHTML = '<option value="">未分配团队</option>' + dashboardTeams.map(team => `<option value="${escapeHtml(team.id)}">${escapeHtml(team.name)}</option>`).join('');
  // 在某个团队页签下新增时，默认就属于这个团队；所属团队已被删除的需求按“未分配团队”显示
  $('requirementTeam').value = task ? (teamOf(task)?.id || '') : dashboardTeams.some(team => team.id === activeRequirementTeam) ? activeRequirementTeam : '';
  const assigneeId = task?.assigneeAgentId || task?.assignee_agent_id || '';
  $('requirementAssignee').innerHTML = requirementAssigneeOptions($('requirementTeam').value, assigneeId);
  $('requirementAssignee').value = assigneeId;
  requirementPredictedAgentId = '';
  $('requirementAssigneeHint').hidden = true;
  $('requirementFormError').hidden = true;
  const isEditing = Boolean(task);
  $('requirementStageRow').hidden = !isEditing;
  $('requirementForceTransfer').checked = Boolean(task?.payload?.forceTransfer);
  $('requirementPrdUrl').value = task?.payload?.prdUrl || '';
  renderRequirementResult(task);
  renderRequirementFlowActions(task);
  // 新增的需求还没有流转记录
  $('requirementTimeline').hidden = !task;
  $('requirementTimeline').innerHTML = '';
  $('requirementModal').classList.add('open');
  $('requirementModal').setAttribute('aria-hidden', 'false');
  // 新增的需求：第一个阶段要执行时，把会接手的智能体预选到负责人一栏。编辑已有的需求不动它的负责人
  if (task) loadRequirementTimeline(task.id);
  else refreshRequirementAssignee('select');
}

// 新增需求、换了团队或阶段后：这个阶段要执行时，把会接手的智能体预选到负责人一栏，并说明保存后会怎样。
// mode：select 直接换成预选的结果（阶段变了，原来的负责人是给原阶段用的）；keep 用户没有另选别人时才换
async function refreshRequirementAssignee(mode) {
  const stage = $('requirementId').value ? $('requirementStage').value : '需求登记';
  const hint = $('requirementAssigneeHint');
  const prediction = await predictStageOwner($('requirementTeam').value, stage);
  // 用户又改了别的，晚回来的结果不用
  if (prediction.requestId !== flowOwnerRequest) return;
  hint.hidden = false;
  if (!prediction.applies) {
    requirementPredictedAgentId = '';
    // “不停留”的阶段保存后直接进入下一阶段；最后一个阶段没有下一阶段，进来就走完
    const kind = flowRuleOf(stage)?.kind;
    hint.textContent = kind === 'pass'
      ? (isLastStage(stage) ? `“${stage}”不用执行，保存后这条需求就走完了。` : `“${stage}”不停留，保存后直接进入下一阶段并安排负责人。`)
      : stage === '需求登记' ? '保存后停在“需求登记”，点卡片上的“开始”后按流转规则自动推进。'
        : isLastStage(stage) ? `“${stage}”不执行，进入后等人确认发布。` : `“${stage}”不执行，进入后等人点“通过”。`;
    return;
  }
  const select = $('requirementAssignee');
  if (prediction.agent) {
    const follow = mode === 'select' || select.value === '' || select.value === requirementPredictedAgentId;
    // 选项里还没有这个成员时（比如刚换了团队）把候选补全
    if (follow && ![...select.options].some(option => option.value === prediction.agent.id)) select.innerHTML = requirementAssigneeOptions($('requirementTeam').value, prediction.agent.id);
    if (follow) select.value = prediction.agent.id;
    requirementPredictedAgentId = prediction.agent.id;
    hint.textContent = `保存后交给 ${prediction.agent.name}（${prediction.agent.roleName || '未分配角色'}）执行“${stage}”${prediction.agent.status === 'offline' ? '，它当前离线，上线后执行' : ''}。`;
    return;
  }
  if (mode === 'select' || select.value === requirementPredictedAgentId) select.value = '';
  requirementPredictedAgentId = '';
  hint.textContent = `${prediction.reason}。保存后停在“${stage}”，可以在这里手动指派。`;
}

function closeRequirementModal() {
  $('requirementModal').classList.remove('open');
  $('requirementModal').setAttribute('aria-hidden', 'true');
}

$('addRequirementButton').addEventListener('click', () => openRequirementModal());
$('requirementTeam').addEventListener('change', () => {
  const assigneeId = $('requirementAssignee').value;
  $('requirementAssignee').innerHTML = requirementAssigneeOptions($('requirementTeam').value, assigneeId);
  $('requirementAssignee').value = assigneeId;
  // 新增的需求换了团队，会接手的成员可能也变了
  if (!$('requirementId').value) refreshRequirementAssignee('keep');
});
$('requirementStage').addEventListener('change', () => refreshRequirementAssignee('select'));
$('closeRequirementModal').addEventListener('click', closeRequirementModal);
$('cancelRequirementButton').addEventListener('click', closeRequirementModal);
$('requirementFlowActions').addEventListener('click', event => {
  const task = dashboardTasks.find(item => item.id === $('requirementId').value);
  // 需求弹窗里点“开始”“通过”：和卡片上是同一个动作，做完关掉弹窗
  if (task && event.target.closest('#advanceRequirementButton')) runFlowAction(task.id, { action: 'advance' }).then(ok => { if (ok) closeRequirementModal(); });
});

$('requirementForm').addEventListener('submit', async event => {
  event.preventDefault();
  const id = $('requirementId').value;
  const existingTask = id ? dashboardTasks.find(task => task.id === id) : null;
  const stage = id ? $('requirementStage').value : '需求登记';
  const assignee = $('requirementAssignee').value;
  // 在弹窗里改了阶段：其他内容先按原样保存，然后走流转，由主服务按规则安排新阶段的负责人和执行
  const currentStage = existingTask ? getRequirementStage(existingTask) : '';
  const stageChanged = Boolean(existingTask) && stage !== currentStage;
  // 这个阶段不执行时，负责人只是跟进人：选了也不排队。还没取到规则时按原来的方式
  const stageRule = flowRuleOf(stage);
  const executes = !stageRule || stageRule.kind === 'execute' || stageRule.kind === 'confirm';
  let status = stageChanged ? existingTask.status : statusForAssignee(existingTask, assignee);
  if (!executes && (status === 'pending' || status === 'assigned')) status = 'pending';
  const payload = {
    title: $('requirementTitle').value.trim(),
    description: $('requirementDescription').value.trim(),
    status,
    priority: $('requirementPriority').value,
    assigneeAgentId: assignee,
    // 保留挂起标记、工作流字段等不是在这个表单里填写的内容
    payload: {
      ...(existingTask?.payload || {}),
      stage: stageChanged ? currentStage : stage,
      prdUrl: $('requirementPrdUrl').value.trim(),
      forceTransfer: $('requirementForceTransfer').checked,
      teamId: $('requirementTeam').value
    },
    // 重新排队时清掉上一次的执行结果
    ...(status === 'assigned' && existingTask && existingTask.status !== 'assigned' ? { result: null } : {})
  };
  const showError = message => {
    $('requirementFormError').hidden = false;
    $('requirementFormError').textContent = message;
  };
  if (existingTask) {
    if (!payload.payload.forceTransfer && REQUIREMENT_STAGES.indexOf(stage) - REQUIREMENT_STAGES.indexOf(currentStage) > 1) return showError('只能按顺序流转到下一阶段；如需跨阶段流转，请开启“强制流转”。');
    if (stageChanged && existingTask.status === 'running') return showError('这个阶段还在执行中，要改阶段请先挂起。');
  }
  if (!payload.title) return showError('请输入需求标题');
  try {
    const response = await apiFetch(id ? `/api/tasks/${encodeURIComponent(id)}` : '/api/tasks', {
      method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    if (!response.ok) throw new Error((await response.json()).error || '需求保存失败');
    closeRequirementModal();
    if (stageChanged) {
      // 其他内容已经保存成功；流转没有成功时原因已经提示过，刷新看板即可
      if (!await runFlowAction(id, { action: 'move', stage, assigneeAgentId: assignee })) await loadDashboard();
      return;
    }
    await loadDashboard();
  } catch (error) {
    showError(error.message);
  }
});

$('requirementsWorkspace').addEventListener('click', async event => {
  const menuTaskId = event.target.dataset.cardMenu;
  if (menuTaskId) {
    event.stopPropagation();
    openRequirementMenuId = openRequirementMenuId === menuTaskId ? '' : menuTaskId;
    renderRequirementsWorkspace();
    return;
  }

  // 点在菜单内但不属于具体操作（例如置灰的菜单项）时，不触发卡片本身的点击
  if (event.target.closest('[data-card-menu-panel]') && !event.target.dataset.transferTask && !event.target.dataset.suspendTask) {
    event.stopPropagation();
    return;
  }

  const transferTaskId = event.target.dataset.transferTask;
  if (transferTaskId) {
    event.stopPropagation();
    const task = dashboardTasks.find(item => item.id === transferTaskId);
    openRequirementMenuId = '';
    if (task) await advanceStage(task);
    return;
  }

  const suspendTaskId = event.target.dataset.suspendTask;
  if (suspendTaskId) {
    event.stopPropagation();
    const task = dashboardTasks.find(item => item.id === suspendTaskId);
    if (!task) return;
    const suspended = task.status !== 'cancelled';
    openRequirementMenuId = '';
    // 挂起会中止正在执行的任务。解除挂起时回到挂起前的状态；之前在排队或执行中的重新排队
    const before = task.payload?.statusBeforeSuspend;
    const { statusBeforeSuspend, ...rest } = task.payload || {};
    const restored = before === 'running' || before === 'assigned' ? 'assigned' : before || (task.assigneeAgentId || task.assignee_agent_id ? 'assigned' : 'pending');
    const response = await apiFetch(`/api/tasks/${encodeURIComponent(suspendTaskId)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(suspended
        ? { status: 'cancelled', payload: { ...(task.payload || {}), suspended: true, statusBeforeSuspend: task.status } }
        : { status: restored, payload: { ...rest, suspended: false } })
    });
    if (!response.ok) alert((await response.json().catch(() => ({}))).error || (suspended ? '挂起失败' : '解除挂起失败'));
    else await loadDashboard();
    return;
  }

  openRequirementMenuId = '';
  // 卡片右下角的按钮：开始、通过、确认发布、下一阶段
  if (event.target.closest('[data-flow-advance]')) {
    event.stopPropagation();
    const card = event.target.closest('[data-task-id]');
    const task = card ? dashboardTasks.find(item => item.id === card.dataset.taskId) : null;
    if (task) await advanceStage(task);
    return;
  }
  const addStage = event.target.dataset.addStage;
  if (addStage) openRequirementModal(addStage);
  const card = event.target.closest('[data-task-id]');
  const task = card && !addStage ? dashboardTasks.find(item => item.id === card.dataset.taskId) : null;
  if (task) openRequirementModal(getRequirementStage(task), task);
});

$('requirementsWorkspace').addEventListener('dragstart', event => {
  const card = event.target.closest('[data-task-id]');
  if (!card) return;
  draggingTaskId = card.dataset.taskId;
  card.classList.add('dragging');
  event.dataTransfer.effectAllowed = 'move';
});

$('requirementsWorkspace').addEventListener('dragend', event => {
  event.target.closest('[data-task-id]')?.classList.remove('dragging');
  document.querySelectorAll('.agile-card-list.drag-over').forEach(list => list.classList.remove('drag-over'));
  draggingTaskId = '';
});

$('requirementsWorkspace').addEventListener('dragover', event => {
  const list = event.target.closest('[data-drop-stage]');
  if (!list) return;
  event.preventDefault();
  list.classList.add('drag-over');
});

$('requirementsWorkspace').addEventListener('dragleave', event => {
  event.target.closest('[data-drop-stage]')?.classList.remove('drag-over');
});

$('requirementsWorkspace').addEventListener('drop', async event => {
  const list = event.target.closest('[data-drop-stage]');
  if (!list || !draggingTaskId) return;
  event.preventDefault();
  list.classList.remove('drag-over');
  const taskId = draggingTaskId;
  draggingTaskId = '';
  const stage = list.dataset.dropStage;
  const task = dashboardTasks.find(item => item.id === taskId);
  if (!task) return;
  const currentStage = getRequirementStage(task);
  // 放回原来那一列：什么也不做
  if (stage === currentStage) return;
  if (task.status === 'running') return alert('这个阶段还在执行中，要移动请先挂起。');
  if (!task.payload?.forceTransfer && REQUIREMENT_STAGES.indexOf(stage) - REQUIREMENT_STAGES.indexOf(currentStage) > 1) {
    alert('只能按顺序流转到下一阶段；如需跨阶段流转，请先在需求中开启“强制流转”。');
    await loadDashboard();
    return;
  }
  // 拖到哪一列，就按那个阶段的流转规则交给负责人，和卡片上的“流转”是同一个动作
  await runFlowAction(taskId, { action: 'move', stage });
});
