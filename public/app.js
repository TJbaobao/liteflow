const $ = (id) => document.getElementById(id);
let dashboardAgents = [];
let dashboardRoles = [];
let dashboardTeams = [];
let activeAgentRole = '全部';
let activeAgentView = 'roles';
let dashboardWorkflows = [];
let activeWorkflowStatus = '全部';
let teamMemberRoleFilter = '全部';
let selectedTeamAgentIds = new Set();
let selectedTeamWorkflowIds = new Set();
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
    const [health, overview, agents, roles, tasks, resources, workflows, teams] = await Promise.all([
      fetchJson('/api/health'), fetchJson('/api/overview'), fetchJson('/api/agents'),
      fetchJson('/api/roles'), fetchJson('/api/tasks'), fetchJson('/api/resources'), fetchJson('/api/workflows'),
      // 需求的所属团队要从这些团队里选，看板和需求弹窗都要用
      fetchJson('/api/teams')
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
    if ($('agentCountLabel')) $('agentCountLabel').textContent = agents.length;
    if ($('agentsList')) $('agentsList').innerHTML = agents.length ? agents.map(agentMarkup).join('') : '<div class="empty">暂无智能体</div>';
    if ($('taskCountLabel')) $('taskCountLabel').textContent = tasks.length;
    if ($('tasksList')) $('tasksList').innerHTML = tasks.length ? tasks.map(task => itemMarkup('任务', task.title, task.assignee_name || task.role_name || '未分配', taskBadge(task).label, taskBadge(task).className)).join('') : '<div class="empty">暂无任务</div>';
    if ($('resourceCountLabel')) $('resourceCountLabel').textContent = resources.length;
    if ($('resourcesList')) $('resourcesList').innerHTML = resources.length ? resources.map(resource => itemMarkup('资源', resource.name, `${resource.type} · ${resource.scope}`, resource.scope)).join('') : '<div class="empty">暂无共享资源</div>';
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
  $('agentRole').innerHTML = '<option value="">未分配角色</option>' + dashboardRoles.map(role => `<option value="${escapeHtml(role.id)}">${escapeHtml(role.name)}</option>`).join('');
  $('agentRole').value = agent?.role_id || agent?.roleId || '';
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
    roleId: $('agentRole').value,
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

function renderRoleTabs() {
  const roleNames = ['全部', '未分配角色', '产品', '开发', '测试', '运维', '数据库工程师'];
  $('roleTabs').innerHTML = roleNames.map(roleName => {
    const count = roleName === '全部'
      ? dashboardAgents.length
      : roleName === '未分配角色'
        ? dashboardAgents.filter(agent => !agent.role_name).length
        : dashboardAgents.filter(agent => (agent.role_name || '') === roleName).length;
    return `<button class="role-tab ${roleName === activeAgentRole ? 'active' : ''}" data-role="${escapeHtml(roleName)}">${escapeHtml(roleName)} <b>${count}</b></button>`;
  }).join('');
}

function renderAgentWorkspace() {
  const filtered = activeAgentRole === '全部'
    ? dashboardAgents
    : activeAgentRole === '未分配角色'
      ? dashboardAgents.filter(agent => !agent.role_name)
      : dashboardAgents.filter(agent => (agent.role_name || '') === activeAgentRole);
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
  $('drawerTitle').textContent = agent.name;
  const token = agent.tokenUsage || { input: 0, output: 0 };
  const skills = agent.skills || [];
  const mcps = agent.mcpServers || [];
  const currentTask = agent.currentTask;
  $('drawerContent').innerHTML = `<section class="detail-section"><h3>基础信息</h3><div class="detail-grid"><div class="detail-field"><span>角色</span><strong>${escapeHtml(agent.role_name || '未分配')}</strong></div><div class="detail-field"><span>运行状态</span><strong>${escapeHtml(agent.status)}</strong></div><div class="detail-field"><span>健康状态</span><strong>${agent.isActive ? '活跃' : '不活跃'}</strong></div><div class="detail-field"><span>健康探测</span><strong>${escapeHtml(agent.health_message || '尚未探测')}</strong></div></div></section><section class="detail-section"><h3>当前处理任务</h3>${currentTask ? `<div class="task-block"><strong>${escapeHtml(currentTask.title)}</strong><br><span>${escapeHtml(currentTask.status)} · ${escapeHtml(currentTask.priority)}</span></div>` : '<div class="empty" style="padding:20px 0">暂无正在处理的任务</div>'}</section><section class="detail-section"><h3>Token 消耗</h3><div class="detail-grid"><div class="detail-field"><span>输入 Token</span><strong>${token.input.toLocaleString()}</strong></div><div class="detail-field"><span>输出 Token</span><strong>${token.output.toLocaleString()}</strong></div><div class="detail-field"><span>总计</span><strong>${token.total.toLocaleString()}</strong></div></div></section><section class="detail-section"><h3>Skills 列表</h3><div class="tag-list">${skills.length ? skills.map(skill => `<span class="tag ${skill.status || 'available'}">${escapeHtml(skill.name)}</span>`).join('') : '<span class="empty" style="padding:8px 0">暂无 Skills</span>'}</div></section><section class="detail-section"><h3>MCP 列表</h3><div class="tag-list">${mcps.length ? mcps.map(mcp => `<span class="tag ${mcp.status || 'unknown'}">${escapeHtml(mcp.name)} · ${escapeHtml(mcp.status)}</span>`).join('') : '<span class="empty" style="padding:8px 0">暂无 MCP</span>'}</div></section><div class="drawer-actions"><button class="agent-action health" data-drawer-health="${escapeHtml(agent.id)}">健康探测</button><button class="agent-action" data-drawer-edit="${escapeHtml(agent.id)}">编辑智能体</button></div>`;
  $('agentDetailDrawer').classList.add('open');
  $('agentDetailDrawer').setAttribute('aria-hidden', 'false');
}

function closeAgentDetail() {
  $('agentDetailDrawer').classList.remove('open');
  $('agentDetailDrawer').setAttribute('aria-hidden', 'true');
}

function showMainSection(sectionId) {
  document.querySelectorAll('.nav-item').forEach(item => item.classList.toggle('active', item.getAttribute('href') === `#${sectionId}`));
  const isOverview = !['agents-page', 'workflows-page', 'requirements-page'].includes(sectionId);
  document.querySelector('#overview').hidden = !isOverview;
  $('agents-page').hidden = sectionId !== 'agents-page';
  $('workflows-page').hidden = sectionId !== 'workflows-page';
  $('requirements-page').hidden = sectionId !== 'requirements-page';
  const pageTitles = {
    overview: '智能体组织中心',
    'agents-page': '智能体组织',
    'workflows-page': '工作流程',
    'requirements-page': '需求迭代看板'
  };
  $('pageTitle').textContent = pageTitles[sectionId] || '智能体组织中心';
  // 三个页面的“新增”按钮都放在共用的顶栏里，只在自己那一页显示
  $('addRequirementButton').hidden = sectionId !== 'requirements-page';
  $('addAgentPageButton').hidden = sectionId !== 'agents-page';
  $('addWorkflowButton').hidden = sectionId !== 'workflows-page';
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
  if (hash === 'agents-page' || hash === 'workflows-page' || hash === 'requirements-page') showMainSection(hash);
  if (hash === 'overview') showMainSection('overview');
});

const initialHash = location.hash.slice(1);
if (initialHash === 'agents-page' || initialHash === 'workflows-page' || initialHash === 'requirements-page') showMainSection(initialHash);

loadDashboard();
setInterval(loadDashboard, 15000);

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

const fullRequirementNodes = ['需求登记', '需求澄清', 'PRD待评审', '待开发', '开发中', '待测试', '待验收', '待回归', '已发布'];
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

function renderTeamsWorkspace() {
  $('teamsWorkspace').innerHTML = dashboardTeams.length ? dashboardTeams.map(team => {
    const members = team.members || [];
    const workflows = team.workflows || [];
    return `<article class="team-card">
      <div class="team-card-head"><div><strong>${escapeHtml(team.name)}</strong><span>${escapeHtml(team.status)}</span></div><span class="pill ${team.status}">${members.length} 人</span></div>
      <p class="team-description">${escapeHtml(team.description || '暂无团队描述')}</p>
      <div class="team-members">${members.length ? members.map(member => `<span class="team-member-chip">${escapeHtml(member.name)} · ${escapeHtml(member.role_name || '未分配角色')}</span>`).join('') : '<span class="empty">暂无成员</span>'}</div>
      <div class="team-workflows"><span>绑定流程</span>${workflows.length ? workflows.map(workflow => `<span class="team-member-chip">${escapeHtml(workflow.name)}</span>`).join('') : '<span class="empty">未绑定流程</span>'}</div>
      <div class="team-card-actions"><button class="agent-action" data-team-edit="${escapeHtml(team.id)}">编辑</button><button class="agent-action danger" data-team-delete="${escapeHtml(team.id)}">解散团队</button></div>
    </article>`;
  }).join('') : '<div class="empty">暂无团队</div>';
}

function renderTeamMemberList() {
  const roleNames = [...dashboardRoles.map(role => role.name), '未分配角色'];
  const groups = roleNames.map(roleName => {
    const members = dashboardAgents.filter(agent => (agent.role_name || '未分配角色') === roleName);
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
  const payload = {
    name: $('teamName').value.trim(),
    description: $('teamDescription').value.trim(),
    status: $('teamStatus').value,
    agentIds: Array.from(selectedTeamAgentIds),
    workflowIds: Array.from(selectedTeamWorkflowIds)
  };
  if (!payload.name) {
    $('teamFormError').hidden = false;
    $('teamFormError').textContent = '请输入团队名称';
    return;
  }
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
    $('teamFormError').hidden = false;
    $('teamFormError').textContent = error.message;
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
  const stages = ['需求登记', '需求澄清', 'PRD待评审', '待开发', '开发中', '待测试', '待验收', '待回归', '已发布'];
  const payloadStage = task.payload?.stage;
  if (stages.includes(payloadStage)) return payloadStage;
  return stages.find(stage => task.description === stage || task.title?.includes(stage)) || '需求登记';
}

// 需求的下一个阶段；已是最后一个阶段时返回空字符串
function nextStageOf(task) {
  const stages = ['需求登记', '需求澄清', 'PRD待评审', '待开发', '开发中', '待测试', '待验收', '待回归', '已发布'];
  const index = stages.indexOf(getRequirementStage(task));
  return index >= 0 && index < stages.length - 1 ? stages[index + 1] : '';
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
  const rerun = task.assigneeAgentId || task.assignee_agent_id ? (task.status !== 'assigned' && task.status !== 'cancelled') : false;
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
async function advanceStage(task) {
  const nextStage = nextStageOf(task);
  if (!nextStage) return;
  const response = await apiFetch(`/api/tasks/${encodeURIComponent(task.id)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload: { ...(task.payload || {}), stage: nextStage } })
  });
  if (!response.ok) alert((await response.json().catch(() => ({}))).error || '流转失败');
  else await loadDashboard();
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
  const stages = ['需求登记', '需求澄清', 'PRD待评审', '待开发', '开发中', '待测试', '待验收', '待回归', '已发布'];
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
          return `<article class="agile-card ${stageClass}" draggable="true" data-task-id="${escapeHtml(task.id)}">
            <button class="agile-card-menu-button" data-card-menu="${escapeHtml(task.id)}" title="操作">⋯</button>
            <div class="agile-card-menu ${openRequirementMenuId === task.id ? 'open' : ''}" data-card-menu-panel="${escapeHtml(task.id)}">
              <button data-transfer-task="${escapeHtml(task.id)}" ${nextStage ? `title="流转到${escapeHtml(nextStage)}"` : 'disabled title="已是最后一个阶段"'}>流转</button>
              <button data-suspend-task="${escapeHtml(task.id)}">${task.status === 'cancelled' ? '解除挂起' : '挂起'}</button>
            </div>
            <strong class="agile-card-title" title="${escapeHtml(task.title)}">${escapeHtml(task.title)}</strong>
            <div class="agile-card-footer"><span class="agile-card-agent-label">跟进智能体</span><span class="agile-assignee" title="${escapeHtml(task.assignee_name || '未分配')}">${escapeHtml(task.assignee_name || '未分配')}</span></div>
            <div class="agile-card-foot">
              ${task.status !== 'pending' ? `<span class="agile-status ${escapeHtml(taskBadge(task).className)}" title="${escapeHtml(taskBadge(task).label)}">${escapeHtml(taskBadge(task).label)}</span>` : ''}
              ${team ? `<span class="agile-team" title="所属团队：${escapeHtml(team.name)}">${escapeHtml(team.name)}</span>` : ''}
              ${nextStage ? `<button class="agile-next-button" data-next-stage="${escapeHtml(nextStage)}" title="流转到${escapeHtml(nextStage)}">${escapeHtml(nextStage)} →</button>` : ''}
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

function openRequirementModal(stage = '需求登记', task = null) {
  $('requirementModalTitle').textContent = task ? '编辑需求' : '新增需求';
  $('requirementId').value = task?.id || '';
  $('requirementTitle').value = task?.title || '';
  $('requirementDescription').value = task && task.description !== getRequirementStage(task) ? task.description || '' : '';
  $('requirementPriority').value = task?.priority || 'normal';
  $('requirementStage').innerHTML = ['需求登记', '需求澄清', 'PRD待评审', '待开发', '开发中', '待测试', '待验收', '待回归', '已发布'].map(item => `<option value="${escapeHtml(item)}">${escapeHtml(item)}</option>`).join('');
  $('requirementStage').value = task ? getRequirementStage(task) : stage;
  $('requirementTeam').innerHTML = '<option value="">未分配团队</option>' + dashboardTeams.map(team => `<option value="${escapeHtml(team.id)}">${escapeHtml(team.name)}</option>`).join('');
  // 在某个团队页签下新增时，默认就属于这个团队；所属团队已被删除的需求按“未分配团队”显示
  $('requirementTeam').value = task ? (teamOf(task)?.id || '') : dashboardTeams.some(team => team.id === activeRequirementTeam) ? activeRequirementTeam : '';
  const assigneeId = task?.assigneeAgentId || task?.assignee_agent_id || '';
  $('requirementAssignee').innerHTML = requirementAssigneeOptions($('requirementTeam').value, assigneeId);
  $('requirementAssignee').value = assigneeId;
  $('requirementFormError').hidden = true;
  const isEditing = Boolean(task);
  $('requirementStageRow').hidden = !isEditing;
  $('requirementForceTransfer').checked = Boolean(task?.payload?.forceTransfer);
  $('requirementPrdUrl').value = task?.payload?.prdUrl || '';
  renderRequirementResult(task);
  $('requirementModal').classList.add('open');
  $('requirementModal').setAttribute('aria-hidden', 'false');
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
});
$('closeRequirementModal').addEventListener('click', closeRequirementModal);
$('cancelRequirementButton').addEventListener('click', closeRequirementModal);

$('requirementForm').addEventListener('submit', async event => {
  event.preventDefault();
  const id = $('requirementId').value;
  const existingTask = id ? dashboardTasks.find(task => task.id === id) : null;
  const stage = id ? $('requirementStage').value : '需求登记';
  const assignee = $('requirementAssignee').value;
  const status = statusForAssignee(existingTask, assignee);
  const payload = {
    title: $('requirementTitle').value.trim(),
    description: $('requirementDescription').value.trim(),
    status,
    priority: $('requirementPriority').value,
    assigneeAgentId: assignee,
    // 保留挂起标记、工作流字段等不是在这个表单里填写的内容
    payload: {
      ...(existingTask?.payload || {}),
      stage,
      prdUrl: $('requirementPrdUrl').value.trim(),
      forceTransfer: $('requirementForceTransfer').checked,
      teamId: $('requirementTeam').value
    },
    // 重新排队时清掉上一次的执行结果
    ...(status === 'assigned' && existingTask && existingTask.status !== 'assigned' ? { result: null } : {})
  };
  if (id && existingTask) {
    const stages = ['需求登记', '需求澄清', 'PRD待评审', '待开发', '开发中', '待测试', '待验收', '待回归', '已发布'];
    const currentStage = getRequirementStage(existingTask);
    if (!$('requirementForceTransfer').checked && stages.indexOf(stage) - stages.indexOf(currentStage) > 1) {
      $('requirementFormError').hidden = false;
      $('requirementFormError').textContent = '只能按顺序流转到下一阶段；如需跨阶段流转，请开启“强制流转”。';
      return;
    }
  }
  if (!payload.title) {
    $('requirementFormError').hidden = false;
    $('requirementFormError').textContent = '请输入需求标题';
    return;
  }
  try {
    const response = await apiFetch(id ? `/api/tasks/${encodeURIComponent(id)}` : '/api/tasks', {
      method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    if (!response.ok) throw new Error((await response.json()).error || '需求保存失败');
    closeRequirementModal();
    await loadDashboard();
  } catch (error) {
    $('requirementFormError').hidden = false;
    $('requirementFormError').textContent = error.message;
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
  const nextStage = event.target.dataset.nextStage;
  if (nextStage) {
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
  const stage = list.dataset.dropStage;
  const task = dashboardTasks.find(item => item.id === draggingTaskId);
  if (!task) return;
  const stages = ['需求登记', '需求澄清', 'PRD待评审', '待开发', '开发中', '待测试', '待验收', '待回归', '已发布'];
  const currentStage = getRequirementStage(task);
  const forceTransfer = Boolean(task.payload?.forceTransfer);
  if (!forceTransfer && stages.indexOf(stage) - stages.indexOf(currentStage) > 1) {
    alert('只能按顺序流转到下一阶段；如需跨阶段流转，请先在需求中开启“强制流转”。');
    draggingTaskId = '';
    await loadDashboard();
    return;
  }
  const response = await apiFetch(`/api/tasks/${encodeURIComponent(draggingTaskId)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload: { ...(task.payload || {}), stage } })
  });
  draggingTaskId = '';
  if (response.ok) await loadDashboard();
});
