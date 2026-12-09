// 需求迭代看板的流转：阶段名单、每个阶段的规则、卡片上的状态和按钮、负责人预选、流转记录、规则设置。
// 这个文件在 app.js 之前加载，共用它定义的 $、apiFetch、fetchJson、escapeHtml、loadDashboard、getRequirementStage、teamOf、formatTime
// 和各 dashboard* 变量；所以这里只在函数里使用它们，事件监听统一放在 setupFlow() 里，由 app.js 在最后调用

const REQUIREMENT_STAGES = ['需求登记', '需求澄清', 'PRD待评审', '待开发', '开发中', '待测试', '待验收', '待回归', '已发布'];
const FLOW_RUN_LABELS = { completed: '执行完成', failed: '执行失败', incomplete: '报告未完成' };

let flowRuleList = [];       // 每个阶段的规则，从主服务取；改完规则后更新
let flowKindLabels = {};     // 处理方式的文字
let flowRuleDefaults = [];   // 默认规则，规则弹窗里“恢复默认”用
let flowRulesDraft = [];     // 规则弹窗里正在编辑的内容
let flowOwnerRequest = 0;    // 负责人预选的请求编号，晚回来的旧结果不采用

function flowRuleOf(stage) {
  return flowRuleList.find(rule => rule.name === stage) || null;
}

async function loadFlowRules() {
  try {
    const data = await fetchJson('/api/flow/rules');
    flowRuleList = data?.stages || [];
    flowKindLabels = data?.kinds || {};
    flowRuleDefaults = data?.defaults || [];
  } catch {
    // 取不到规则时卡片按原来的方式显示；下一次打开规则设置时再取
  }
}

function isLastStage(stage) {
  return REQUIREMENT_STAGES.indexOf(stage) === REQUIREMENT_STAGES.length - 1;
}

// 要人点的阶段，卡片上显示的状态
function waitingBadge(stage) {
  if (isLastStage(stage)) return { label: '待发布', className: 'assigned', title: '等人确认发布' };
  return stage === '需求登记' ? { label: '待处理', className: 'pending', title: '等人点“开始”' } : { label: '待确认', className: 'assigned', title: '等人点“通过”' };
}

// 需求停在一个要执行的阶段、没有人接手的原因
function waitingReasonFor(task, rule) {
  if (!rule?.roleId) return '';
  if (!teamOf(task)) return '这条需求没有所属团队，打开需求可以指派负责人';
  const roleName = (dashboardRoles || []).find(role => role.id === rule.roleId)?.name || '对应的角色';
  // 担任这个角色的成员都算（一个智能体可以有多个角色）
  const members = (teamOf(task).members || []).filter(member => (member.roleIds || (member.role_id ? [member.role_id] : [])).includes(rule.roleId));
  if (!members.length) return `团队里没有“${roleName}”角色的成员，打开需求可以指派`;
  // 禁用的成员不参与自动流转
  const enabled = members.filter(member => member.status !== 'disabled');
  if (!enabled.length) return `团队里“${roleName}”角色的成员都已禁用，打开需求可以指派`;
  return enabled.some(member => member.metadata?.canExecute) ? '' : `团队里“${roleName}”角色的成员都不能自动执行，打开需求可以改派`;
}

// 这条需求的负责人（在页面加载的全部智能体里找）
function assigneeOf(task) {
  return (dashboardAgents || []).find(agent => agent.id === (task.assigneeAgentId || task.assignee_agent_id)) || null;
}

// 卡片和概览里的状态：按阶段的规则和任务的执行状态一起看
function requirementBadge(task) {
  const status = task.status || 'pending';
  const stage = getRequirementStage(task);
  const rule = flowRuleOf(stage);
  const assignee = assigneeOf(task);
  if (status === 'cancelled') return { label: '已挂起', className: 'cancelled', title: '' };
  // 执行期间客户端会一直心跳；负责人离线说明这台机器断开或停了，这次执行多半没做完，要人处理
  if (status === 'running') {
    return assignee?.status === 'offline'
      ? { label: '执行中断', className: 'failed', title: '负责执行的智能体当前离线，这次执行可能没有做完。可以等它恢复，也可以先挂起再重新执行' }
      : { label: '执行中', className: 'running', title: '' };
  }
  if (status === 'assigned') return { label: '待执行', className: 'assigned', title: assignee?.status === 'offline' ? '负责人当前离线，上线后自动执行' : '' };
  // 执行失败的结果在拖回不执行的阶段后还留着（方便看原因），所以只按任务的执行状态显示这两种
  if (status === 'failed') {
    return task.result?.incomplete === true
      ? { label: '未完成', className: 'failed', title: '智能体报告这个阶段没有做完，等您处理' }
      : { label: '执行失败', className: 'failed', title: '打开需求能看到原因，可以重新执行或拖回之前的阶段' };
  }
  const kind = rule?.kind || '';
  // 确认发布后主服务在需求上记下标记
  if (isLastStage(stage) && task.payload?.published === true) return { label: '已完成', className: 'completed', title: '' };
  if (kind === 'wait' || kind === 'pass') return waitingBadge(stage);
  if (status === 'pending') return { label: '待指派', className: 'pending', title: waitingReasonFor(task, rule) || '还没有负责人，打开需求可以指派' };
  if (kind === 'confirm') return waitingBadge(stage);
  return { label: '已完成', className: 'completed', title: '' };
}

// 卡片和需求弹窗里的推进按钮：要人点的阶段显示“开始”“通过”“确认发布”，排队和执行中不显示；
// 智能体执行的阶段执行完等人通过时显示“通过”，没有执行或执行失败时可以不等它直接往下走
function requirementAction(task) {
  const status = task.status || 'pending';
  if (status === 'cancelled' || status === 'running') return null;
  const stage = getRequirementStage(task);
  const rule = flowRuleOf(stage);
  const last = isLastStage(stage);
  const next = REQUIREMENT_STAGES[REQUIREMENT_STAGES.indexOf(stage) + 1] || '';
  const skip = { label: '下一阶段 →', title: '不等这个阶段执行，直接进入下一阶段' };
  const pass = { label: stage === '需求登记' ? '开始 →' : last ? '确认发布' : '通过 →', title: last ? '确认这条需求已经发布' : `进入${next}，并按规则安排负责人` };
  // 还没取到规则时按原来的方式显示
  if (!rule) return last ? null : skip;
  // 最后一个阶段确认过发布后就没有按钮了
  if (last && task.payload?.published === true) return null;
  // 排队中不显示按钮（比如规则改了之后，原先排队的需求还在等），要流转可以用卡片菜单里的“流转”
  if (status === 'assigned') return null;
  if (rule.kind === 'wait' || rule.kind === 'pass') return pass;
  if (rule.kind === 'confirm' && status === 'completed') return pass;
  // 最后一个阶段没有“下一阶段”可以走
  return last ? null : skip;
}

// 调主服务的流转接口。停下来的原因（比如团队里没有对应角色）要告诉用户
async function runFlowAction(taskId, body) {
  const response = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/flow`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) alert(result.error || '流转失败');
  else {
    await loadDashboard();
    if (result.flowWaiting) alert(`需求已经进入“${result.payload?.stage || ''}”，但没有人接手：${result.flowWaiting}`);
  }
  return response.ok;
}

// 需求进入某个阶段时会交给谁。这个阶段不需要执行时 applies 为 false
async function predictStageOwner(teamId, stage) {
  const requestId = ++flowOwnerRequest;
  const rule = flowRuleOf(stage);
  // 不执行的阶段没有人接手
  if (!rule || !['execute', 'confirm'].includes(rule.kind)) return { requestId, stage, applies: false, agent: null, reason: '' };
  const response = await apiFetch(`/api/flow/owner?teamId=${encodeURIComponent(teamId || '')}&stage=${encodeURIComponent(stage)}`);
  const result = await response.json().catch(() => ({}));
  return { requestId, stage, applies: true, agent: response.ok ? result.agent : null, reason: response.ok ? result.reason || '' : '' };
}

function renderRequirementTimeline(events) {
  if (!events.length) return '<li class="empty">还没有流转记录</li>';
  return [...events].reverse().map(event => {
    const when = formatTime(event.createdAt);
    const by = event.source === 'auto' ? '自动' : '手动';
    const head = event.type === 'run'
      ? `${event.stage} · ${event.agentName || '未知智能体'} · ${FLOW_RUN_LABELS[event.status] || event.status || '执行'}`
      : event.type === 'done' ? (event.source === 'auto' ? '走完了，自动标记为已发布' : '确认发布，这条需求走完了')
        : `进入 ${event.stage}${event.agentName ? `，交给 ${event.agentName}` : ''}`;
    const meta = [when, event.type === 'run' ? '' : by, event.note].filter(Boolean).join(' · ');
    return `<li class="${escapeHtml(event.type)}"><div><strong>${escapeHtml(head)}</strong><span>${escapeHtml(meta)}</span></div>${event.summary ? `<details><summary>查看结论</summary><pre>${escapeHtml(event.summary)}</pre></details>` : ''}</li>`;
  }).join('');
}

// 需求弹窗里的流转记录：只有详情接口带记录，打开弹窗时单独取一次
async function loadRequirementTimeline(taskId) {
  const section = $('requirementTimeline');
  section.hidden = false;
  section.innerHTML = '<h3>流转记录</h3><p class="form-hint">加载中…</p>';
  try {
    const detail = await fetchJson(`/api/tasks/${encodeURIComponent(taskId)}`);
    // 网络慢的时候用户可能已经打开了另一条需求
    if ($('requirementId').value !== taskId) return;
    section.innerHTML = `<h3>流转记录</h3><ul class="requirement-timeline">${renderRequirementTimeline(detail.events || [])}</ul>`;
  } catch (error) {
    if ($('requirementId').value !== taskId) return;
    section.innerHTML = `<h3>流转记录</h3><p class="form-hint">流转记录读取失败：${escapeHtml(error.message)}</p>`;
  }
}

// 需求弹窗里的推进按钮（开始、通过、确认发布、下一阶段），和卡片上是同一个动作
function renderRequirementFlowActions(task) {
  const box = $('requirementFlowActions');
  const action = task ? requirementAction(task) : null;
  box.hidden = !action;
  box.innerHTML = action ? `<button type="button" id="advanceRequirementButton" class="primary-button">${escapeHtml(action.label)}</button><span class="form-hint">${escapeHtml(action.title)}</span>` : '';
}

function renderFlowRulesGrid() {
  const roles = (dashboardRoles || []).map(role => `<option value="${escapeHtml(role.id)}">${escapeHtml(role.name)}</option>`).join('');
  const kinds = Object.entries(flowKindLabels).map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`).join('');
  const head = '<div class="flow-rules-head">阶段</div><div class="flow-rules-head">处理方式</div><div class="flow-rules-head">角色</div><div class="flow-rules-head">阶段说明（选填，告诉智能体这个阶段要做什么）</div>';
  $('flowRulesGrid').innerHTML = head + flowRulesDraft.map((rule, index) => {
    const needsRole = rule.kind === 'execute' || rule.kind === 'confirm';
    // 最后一个阶段没有“下一阶段”：选“不停留”是进来就走完，选“智能体执行”是执行完就走完
    const options = isLastStage(rule.name)
      ? kinds.replace(/(value="pass"[^>]*>)[^<]*<\/option>/, '$1不执行，进入后自动完成</option>').replace(/(value="execute"[^>]*>)[^<]*<\/option>/, '$1智能体执行，完成后自动完成</option>')
      : kinds;
    return `<div class="flow-rule-stage">${escapeHtml(rule.name)}</div>
      <div><select data-rule-kind="${index}" aria-label="${escapeHtml(rule.name)}的处理方式">${options.replace(`value="${rule.kind}"`, `value="${rule.kind}" selected`)}</select></div>
      <div><select data-rule-role="${index}" aria-label="${escapeHtml(rule.name)}对应的角色" ${needsRole ? '' : 'disabled'}><option value=""${rule.roleId ? '' : ' selected'}>不需要</option>${roles.replace(`value="${escapeHtml(rule.roleId)}"`, `value="${escapeHtml(rule.roleId)}" selected`)}</select></div>
      <div><textarea data-rule-instruction="${index}" rows="2" maxlength="1000" aria-label="${escapeHtml(rule.name)}的阶段说明" placeholder="${needsRole ? '例如：整理这个阶段要交付的内容' : '这个阶段不执行'}" ${needsRole ? '' : 'disabled'}>${escapeHtml(rule.instruction)}</textarea></div>`;
  }).join('');
}

function openFlowRulesModal() {
  flowRulesDraft = (flowRuleList.length ? flowRuleList : flowRuleDefaults).map(rule => ({ ...rule }));
  if (!flowRulesDraft.length) {
    alert('还没有取到流转规则，请刷新页面后再试');
    return;
  }
  renderFlowRulesGrid();
  $('flowRulesError').hidden = true;
  $('flowRulesModal').classList.add('open');
  $('flowRulesModal').setAttribute('aria-hidden', 'false');
}

function closeFlowRulesModal() {
  $('flowRulesModal').classList.remove('open');
  $('flowRulesModal').setAttribute('aria-hidden', 'true');
}

function setupFlow() {
  $('flowRulesButton').addEventListener('click', openFlowRulesModal);
  $('closeFlowRulesModal').addEventListener('click', closeFlowRulesModal);
  $('cancelFlowRulesButton').addEventListener('click', closeFlowRulesModal);
  $('resetFlowRulesButton').addEventListener('click', () => {
    flowRulesDraft = flowRuleDefaults.map(rule => ({ ...rule }));
    renderFlowRulesGrid();
  });
  // 表单里改了什么就记到草稿里。下拉框选完同时会触发 input 和 change，文本域每敲一个字触发 input，两种都听
  const syncRuleDraft = event => {
    const field = Object.keys(event.target.dataset).find(name => name.startsWith('rule'));
    if (!field) return;
    const name = { ruleKind: 'kind', ruleRole: 'roleId', ruleInstruction: 'instruction' }[field];
    flowRulesDraft[Number(event.target.dataset[field])][name] = event.target.value;
  };
  $('flowRulesGrid').addEventListener('input', syncRuleDraft);
  // 改了处理方式：只有要执行的两个方式需要选角色和填说明
  $('flowRulesGrid').addEventListener('change', event => {
    syncRuleDraft(event);
    const kind = event.target.dataset.ruleKind;
    if (kind === undefined) return;
    const needsRole = ['execute', 'confirm'].includes(event.target.value);
    const row = event.target.parentElement.parentElement;
    const index = Number(kind);
    row.querySelector(`[data-rule-role="${index}"]`).disabled = !needsRole;
    row.querySelector(`[data-rule-instruction="${index}"]`).disabled = !needsRole;
  });
  $('flowRulesForm').addEventListener('submit', async event => {
    event.preventDefault();
    const submitButton = event.submitter;
    if (submitButton) submitButton.disabled = true;
    try {
      const response = await apiFetch('/api/flow/rules', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stages: flowRulesDraft }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || '规则保存失败');
      flowRuleList = result.stages || flowRulesDraft;
      closeFlowRulesModal();
      await loadDashboard();
    } catch (error) {
      $('flowRulesError').hidden = false;
      $('flowRulesError').textContent = error.message;
    } finally {
      if (submitButton) submitButton.disabled = false;
    }
  });
}
