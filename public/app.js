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

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char]);
}

function itemMarkup(icon, title, subtitle, pill, pillClass = '') {
  return `<div class="list-item"><div class="item-avatar">${escapeHtml(icon)}</div><div class="item-main"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(subtitle)}</span></div><span class="pill ${pillClass}">${escapeHtml(pill)}</span></div>`;
}

async function fetchJson(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

async function loadDashboard() {
  const refreshButton = $('refreshButton');
  refreshButton.disabled = true;
  refreshButton.textContent = '加载中…';

  try {
    const [health, overview, agents, roles, tasks, resources, workflows] = await Promise.all([
      fetchJson('/api/health'), fetchJson('/api/overview'), fetchJson('/api/agents'),
      fetchJson('/api/roles'), fetchJson('/api/tasks'), fetchJson('/api/resources'), fetchJson('/api/workflows')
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
    if ($('agentCountLabel')) $('agentCountLabel').textContent = agents.length;
    if ($('agentsList')) $('agentsList').innerHTML = agents.length ? agents.map(agentMarkup).join('') : '<div class="empty">暂无智能体</div>';
    if ($('taskCountLabel')) $('taskCountLabel').textContent = tasks.length;
    if ($('tasksList')) $('tasksList').innerHTML = tasks.length ? tasks.map(task => itemMarkup('任务', task.title, task.assignee_name || task.role_name || '未分配', task.status || 'pending', task.status || '')).join('') : '<div class="empty">暂无任务</div>';
    if ($('resourceCountLabel')) $('resourceCountLabel').textContent = resources.length;
    if ($('resourcesList')) $('resourcesList').innerHTML = resources.length ? resources.map(resource => itemMarkup('资源', resource.name, `${resource.type} · ${resource.scope}`, resource.scope)).join('') : '<div class="empty">暂无共享资源</div>';
    if ($('workflowCountLabel')) $('workflowCountLabel').textContent = workflows.length;
    if ($('workflowsList')) $('workflowsList').innerHTML = workflows.length ? workflows.map(workflow => itemMarkup('流程', workflow.name, workflow.description || '未填写描述', workflow.status)).join('') : '<div class="empty">暂无工作流</div>';

    if ($('workflowStatusTabs') && $('workflowsWorkspace')) {
      renderWorkflowTabs();
      renderWorkflowsWorkspace();
    }
  } catch (error) {
    $('serviceStatus').textContent = '连接失败';
    document.querySelectorAll('.list-content').forEach(element => {
      element.innerHTML = `<div class="error-banner">数据加载失败：${escapeHtml(error.message)}</div>`;
    });
  } finally {
    refreshButton.disabled = false;
    refreshButton.textContent = '↻ 刷新数据';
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

$('refreshButton').addEventListener('click', loadDashboard);
$('addAgentButton').addEventListener('click', () => openAgentModal());
$('closeAgentModal').addEventListener('click', closeAgentModal);
$('cancelAgentButton').addEventListener('click', closeAgentModal);

$('agentsList').addEventListener('click', async event => {
  const editId = event.target.dataset.edit;
  const deleteId = event.target.dataset.delete;
  const healthId = event.target.dataset.health;
  if (editId) openAgentModal(await fetchJson(`/api/agents/${encodeURIComponent(editId)}`));
  if (deleteId && confirm('确定删除这个智能体吗？')) {
    const response = await fetch(`/api/agents/${encodeURIComponent(deleteId)}`, { method: 'DELETE' });
    if (response.ok) await loadDashboard();
  }
  if (healthId) {
    const response = await fetch(`/api/agents/${encodeURIComponent(healthId)}/health`, { method: 'POST' });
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
    roleId: $('agentRole').value || undefined,
    healthUrl: $('agentHealthUrl').value.trim(),
    isActive: $('agentIsActive').checked,
    probeMethod: $('agentProbeMethod').value,
    probeHeaders,
    probeTimeoutMs: Number($('agentProbeTimeout').value),
    expectedStatus: Number($('agentExpectedStatus').value),
    metadata: {}
  };
  try {
    const response = await fetch(id ? `/api/agents/${encodeURIComponent(id)}` : '/api/agents', {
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
    const taskCount = agent.status === 'busy' ? '处理中' : '空闲';
    const skillsCount = agent.skills?.length ?? 0;
    const mcpCount = agent.mcpServers?.length ?? 0;
    return `<article class="agent-card" data-agent-id="${escapeHtml(agent.id)}"><div class="agent-card-head"><div class="item-avatar">${escapeHtml((agent.name || 'A').slice(0, 2).toUpperCase())}</div><div class="agent-card-name"><strong>${escapeHtml(agent.name)}</strong><span>${escapeHtml(agent.role_name || '未分配角色')}</span></div><span class="pill ${agent.status || 'offline'}">${escapeHtml(agent.status || 'offline')}</span></div><div class="agent-card-metrics"><div><span>当前任务</span><strong>${escapeHtml(taskCount)}</strong></div><div><span>Token</span><strong>${token.toLocaleString()}</strong></div><div><span>Skills / MCP</span><strong>${skillsCount} / ${mcpCount}</strong></div></div></article>`;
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
  const agentsPage = $('agents-page');
  const workflowsPage = $('workflows-page');
  if (sectionId === 'agents-page') {
    document.querySelector('#overview').hidden = true;
    agentsPage.hidden = false;
    workflowsPage.hidden = true;
    renderRoleTabs();
    renderAgentWorkspace();
    if (activeAgentView === 'teams') loadTeams().catch(error => alert(error.message));
  } else if (sectionId === 'workflows-page') {
    document.querySelector('#overview').hidden = true;
    agentsPage.hidden = true;
    workflowsPage.hidden = false;
  } else {
    document.querySelector('#overview').hidden = false;
    agentsPage.hidden = true;
    workflowsPage.hidden = true;
  }
  const pageTitles = {
    overview: '智能体组织中心',
    'agents-page': '智能体组织',
    'workflows-page': '工作流程'
  };
  $('pageTitle').textContent = pageTitles[sectionId] || '智能体组织中心';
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
    const response = await fetch(`/api/agents/${encodeURIComponent(healthId)}/health`, { method: 'POST' });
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
  if (hash === 'agents-page' || hash === 'workflows-page') showMainSection(hash);
  if (hash === 'overview') showMainSection('overview');
});

const initialHash = location.hash.slice(1);
if (initialHash === 'agents-page' || initialHash === 'workflows-page') showMainSection(initialHash);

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
      <div class="workflow-actions"><button class="agent-action" data-workflow-view="${escapeHtml(workflow.id)}">查看</button><button class="agent-action health" data-workflow-run="${escapeHtml(workflow.id)}">运行</button><button class="agent-action danger" data-workflow-delete="${escapeHtml(workflow.id)}">删除</button></div>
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
  const runId = event.target.dataset.workflowRun;
  const deleteId = event.target.dataset.workflowDelete;

  if (deleteId) {
    if (!confirm('确定删除这个工作流吗？')) return;
    const response = await fetch(`/api/workflows/${encodeURIComponent(deleteId)}`, { method: 'DELETE' });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      alert(result.error || '工作流删除失败');
      return;
    }
    await loadDashboard();
    renderWorkflowTabs();
    renderWorkflowsWorkspace();
    return;
  }

  if (runId) {
    const response = await fetch(`/api/workflows/${encodeURIComponent(runId)}/run`, { method: 'POST' });
    const result = await response.json();
    if (!response.ok) alert(result.error || '工作流运行失败');
    else alert(`工作流已运行，共创建 ${result.tasks.length} 个任务`);
    await loadDashboard();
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
    const response = await fetch('/api/workflows', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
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
    return `<article class="team-card"><div class="team-card-head"><div><strong>${escapeHtml(team.name)}</strong><span>${escapeHtml(team.status)}</span></div><span class="pill ${team.status}">${members.length} 人</span></div><p class="team-description">${escapeHtml(team.description || '暂无团队描述')}</p><div class="team-members">${members.length ? members.map(member => `<span class="team-member-chip">${escapeHtml(member.name)} · ${escapeHtml(member.role_name || '未分配角色')}</span>`).join('') : '<span class="empty">暂无成员</span>'}</div><div class="team-card-actions"><button class="agent-action danger" data-team-delete="${escapeHtml(team.id)}">解散团队</button></div></article>`;
  }).join('') : '<div class="empty">暂无团队</div>';
}

function openTeamModal() {
  $('teamName').value = '';
  $('teamDescription').value = '';
  $('teamStatus').value = 'active';
  $('teamFormError').hidden = true;
  teamMemberRoleFilter = '全部';
  selectedTeamAgentIds = new Set();
  renderTeamMemberList();
  $('teamModal').classList.add('open');
  $('teamModal').setAttribute('aria-hidden', 'false');
}

function closeTeamModal() {
  $('teamModal').classList.remove('open');
  $('teamModal').setAttribute('aria-hidden', 'true');
}

function renderTeamMemberList() {
  const roleNames = ['产品', '开发', '测试'];
  const groups = roleNames.map(roleName => {
    const members = dashboardAgents.filter(agent => agent.role_name === roleName);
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

$('agentViewTabs').addEventListener('click', event => {
  const button = event.target.closest('[data-agent-view]');
  if (!button) return;
  activeAgentView = button.dataset.agentView;
  document.querySelectorAll('[data-agent-view]').forEach(tab => tab.classList.toggle('active', tab === button));
  $('roleView').hidden = activeAgentView !== 'roles';
  $('teamView').hidden = activeAgentView !== 'teams';
  if (activeAgentView === 'teams') loadTeams().catch(error => alert(error.message));
});

$('addTeamButton').addEventListener('click', openTeamModal);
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
  const agentIds = Array.from(selectedTeamAgentIds);
  const payload = { name: $('teamName').value.trim(), description: $('teamDescription').value.trim(), status: $('teamStatus').value, agentIds };
  if (!payload.name) {
    $('teamFormError').hidden = false;
    $('teamFormError').textContent = '请输入团队名称';
    return;
  }
  try {
    const response = await fetch('/api/teams', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (!response.ok) throw new Error((await response.json()).error || '团队保存失败');
    closeTeamModal();
    await loadTeams();
  } catch (error) {
    $('teamFormError').hidden = false;
    $('teamFormError').textContent = error.message;
  }
});

$('teamsWorkspace').addEventListener('click', async event => {
  const teamId = event.target.dataset.teamDelete;
  if (!teamId || !confirm('确定解散这个团队吗？')) return;
  const response = await fetch(`/api/teams/${encodeURIComponent(teamId)}`, { method: 'DELETE' });
  if (!response.ok) alert('团队解散失败');
  await loadTeams();
});
