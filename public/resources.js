// 公共资源页：已上架的 Skill 和 MCP 服务、从各机器上报的能力里上架、详情里的安装内容。
// 这个文件在 app.js 之前加载，共用它定义的 $、apiFetch、fetchJson、escapeHtml、loadDashboard、showMainSection、closeAgentDetail 和各 dashboard* 变量；
// 所以这里只在函数里使用它们，事件监听统一放在 setupResourcesPage() 里，由 app.js 在最后调用

let resourceFormHolders = [];   // 新增或编辑弹窗里“来源智能体”的候选
let resourceDetail = null;      // 抽屉里正在显示的资源（带安装信息的详情）
let resourceInstallAgent = '';  // 详情里选定的目标智能体
let resourceSkillMarkdown = ''; // 已上传技能的 SKILL.md 内容
let keptResourceSource = null;  // 编辑时原来的来源已经不在候选里：保存时原样保留

const RESOURCE_TYPE_LABELS = { skill: 'Skill', mcp: 'MCP 服务' };
const RESOURCE_FILE_LABELS = { none: '未上传文件', pending: '等待上传', ready: '文件就绪', failed: '上传失败' };
const JSON_HEADERS = { 'Content-Type': 'application/json' };

function resourceTypeLabel(type) { return RESOURCE_TYPE_LABELS[type] || type; }

function truncateText(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function formatSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value ?? '') : date.toLocaleString('zh-CN', { hour12: false });
}

// MCP 的一行摘要：本地启动显示命令和参数，远程显示地址
function mcpSummary(definition) {
  if (!definition || typeof definition !== 'object') return '';
  if (definition.transport === 'stdio') return [definition.command, ...(Array.isArray(definition.args) ? definition.args : [])].filter(Boolean).join(' ');
  return String(definition.url || '');
}

// 组织概览“公共资源”面板里的一行，点击进入公共资源页并打开详情
function resourceOverviewMarkup(resource) {
  const description = String(resource.content?.description || '');
  const type = resourceTypeLabel(resource.type);
  return `<div class="list-item" data-resource-open="${escapeHtml(resource.id)}" title="查看详情"><div class="item-avatar">${escapeHtml(type.slice(0, 2))}</div><div class="item-main"><strong>${escapeHtml(resource.name)}</strong><span>${escapeHtml(description || type)}</span></div><span class="pill">${escapeHtml(type)}</span></div>`;
}

// 智能体详情里的一个技能或 MCP：悬停能看到说明或启动定义；还没有上架的旁边带“上架”
function capabilityTagMarkup(type, item) {
  const summary = type === 'skill' ? '' : mcpSummary(item);
  const label = type === 'skill' ? item.name : `${item.name} · ${summary ? truncateText(summary, 48) : item.status || 'unknown'}`;
  const detail = type === 'skill' ? item.description || '' : [summary, (item.env || []).length ? `环境变量：${item.env.join('、')}` : ''].filter(Boolean).join('\n');
  const listed = dashboardResources.some(resource => resource.type === type && resource.name === item.name);
  const tagClass = type === 'skill' ? item.status || 'available' : item.status || 'unknown';
  return `<span class="capability-tag"><span class="tag ${escapeHtml(tagClass)}"${detail ? ` title="${escapeHtml(detail)}"` : ''}>${escapeHtml(label)}</span>${listed ? '' : `<button class="agent-action" data-promote-type="${type}" data-promote-name="${escapeHtml(item.name)}">上架</button>`}</span>`;
}

function resourceMatches(type, name, description) {
  if (activeResourceType !== 'all' && type !== activeResourceType) return false;
  const keyword = resourceSearchText.trim().toLowerCase();
  return !keyword || `${name} ${description ?? ''}`.toLowerCase().includes(keyword);
}

function holdersMarkup(holders, limit) {
  const list = Array.isArray(holders) ? holders : [];
  if (!list.length) return '<span class="resource-muted">没有智能体上报这个能力</span>';
  const shown = list.slice(0, limit).map(holder => `<span class="resource-holder${holder.online ? '' : ' offline'}">${escapeHtml(holder.agentName)}</span>`).join('');
  return shown + (list.length > limit ? `<span class="resource-muted">等 ${list.length} 个</span>` : '');
}

function fileStateMarkup(files, source) {
  const state = files?.status || 'none';
  let label = RESOURCE_FILE_LABELS[state] || state;
  if (state === 'pending') label = `等待 ${source?.hostname || '来源机器'} 上传文件`;
  else if (state === 'ready') label = `文件就绪 · ${Number(files.count) || 0} 个 · ${formatSize(files.size)}`;
  else if (state === 'failed') label = `上传失败：${files.error || '原因未知'}`;
  return `<span class="file-state ${escapeHtml(state)}" title="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
}

function resourceCardMarkup(resource) {
  const content = resource.content || {};
  const type = resourceTypeLabel(resource.type);
  // 卡片标题下的一行：MCP 显示启动命令或地址，Skill 显示仓库地址
  const summary = resource.type === 'mcp' ? mcpSummary(content) : content.repoUrl || 'Skill';
  const foot = resource.type === 'skill'
    ? fileStateMarkup(content.files, content.source)
    : `<span class="file-state">${escapeHtml(content.transport === 'stdio' ? '本地启动' : '远程地址')}${(content.env || []).length ? ` · ${content.env.length} 个环境变量` : ''}</span>`;
  return `<article class="resource-card" data-resource-id="${escapeHtml(resource.id)}"><div class="resource-card-head"><div class="item-avatar">${escapeHtml(type.slice(0, 2))}</div><div class="resource-card-title"><strong>${escapeHtml(resource.name)}</strong><span>${escapeHtml(summary)}</span></div><span class="type-badge ${escapeHtml(resource.type)}">${escapeHtml(type)}</span></div><p class="resource-description" title="${escapeHtml(content.description || '')}">${escapeHtml(content.description || '暂无说明')}</p><div class="resource-holders">${holdersMarkup(resource.holders, 4)}</div><div class="resource-card-foot">${foot}<button class="agent-action danger" data-resource-delete="${escapeHtml(resource.id)}">删除</button></div></article>`;
}

function capabilityRowMarkup(capability) {
  // 旧版本客户端只报名称，这样的 MCP 要在上架时手工填写定义
  const detail = capability.type === 'skill' ? capability.description || '暂无说明' : mcpSummary(capability.definition) || '还没有安装定义，上架时手工填写';
  return `<div class="capability-row"><span class="type-badge ${escapeHtml(capability.type)}">${escapeHtml(resourceTypeLabel(capability.type))}</span><div class="item-main"><strong>${escapeHtml(capability.name)}</strong><span title="${escapeHtml(detail)}">${escapeHtml(detail)}</span></div><div class="resource-holders">${holdersMarkup(capability.holders, 2)}</div><button class="agent-action" data-promote-type="${capability.type}" data-promote-name="${escapeHtml(capability.name)}">上架</button></div>`;
}

// 公共资源页的两块内容：已上架的资源，和各机器上报了但还没有上架的能力
function renderResourcesPage() {
  const resources = dashboardResources.filter(resource => resourceMatches(resource.type, resource.name, resource.content?.description));
  $('resourcesWorkspace').innerHTML = resources.length ? resources.map(resourceCardMarkup).join('') : `<div class="empty" style="grid-column:1/-1">${dashboardResources.length ? '没有符合条件的资源' : '还没有公共资源：从下面的“从智能体能力发现”里上架，或者点右上角“新增资源”'}</div>`;
  const capabilities = dashboardCapabilities.filter(capability => !capability.resourceId && resourceMatches(capability.type, capability.name, capability.description));
  $('capabilityCountLabel').textContent = capabilities.length;
  // 空列表有三种情况：还没有任何上报、上报的都已上架、被筛选条件筛掉了
  const unlisted = dashboardCapabilities.some(capability => !capability.resourceId);
  const capabilityEmpty = !dashboardCapabilities.length ? '还没有智能体上报 Skill 或 MCP 服务' : unlisted ? '没有符合条件的能力' : '上报的能力都已上架';
  $('capabilityList').innerHTML = capabilities.length ? capabilities.map(capabilityRowMarkup).join('') : `<div class="empty">${capabilityEmpty}</div>`;
  // 抽屉里正在等待上传时跟着刷新详情，传完后状态能自己更新；其他时候不打断正在看的内容
  if ($('agentDetailDrawer').classList.contains('open') && resourceDetail?.install?.files?.status === 'pending') {
    openResourceDetail(resourceDetail.id, { keepScroll: true }).catch(() => {});
  }
}

async function deleteResource(resourceId) {
  const resource = dashboardResources.find(item => item.id === resourceId) || (resourceDetail?.id === resourceId ? resourceDetail : null);
  if (!confirm(`确定删除${resource?.type === 'skill' ? ' Skill' : ''}「${resource?.name || resourceId}」吗？已上传的文件会一起删除。`)) return;
  const response = await apiFetch(`/api/resources/${encodeURIComponent(resourceId)}`, { method: 'DELETE' });
  if (!response.ok) alert((await response.json().catch(() => ({}))).error || '删除失败');
  if (resourceDetail?.id === resourceId) {
    resourceDetail = null;
    closeAgentDetail();
  }
  await loadDashboard();
}

// “来源智能体”的候选是上报里有这个技能或 MCP 的智能体；preferred 用来保留原来的选择
function renderResourceSourceOptions(preferred = '') {
  $('resourceSource').innerHTML = '<option value="">不关联</option>' + resourceFormHolders.map((holder, index) => `<option value="${index}">${escapeHtml(holder.agentName)}${holder.online ? '' : '（离线）'}</option>`).join('');
  $('resourceSource').value = resourceFormHolders.some((_holder, index) => String(index) === preferred) ? preferred : '';
}

// 下拉里选中的候选。“不关联”的值是空串，Number('') 是 0，不能直接当下标用
function selectedHolder(holders, value) {
  return value === '' || value === undefined || value === null ? null : holders[Number(value)] || null;
}

// 上传开关跟着选中的来源走：只有新版本客户端上报的技能带目录信息，这样的来源才能上传文件
function syncResourceUploadOption() {
  if ($('resourceUploadLabel').hidden) return;
  const holder = selectedHolder(resourceFormHolders, $('resourceSource').value);
  const selectable = Boolean(holder?.dir);
  $('resourceUploadFiles').disabled = !selectable;
  if (!selectable) $('resourceUploadFiles').checked = false;
  $('resourceUploadHint').textContent = selectable
    ? '由来源机器上的客户端读取这个 Skill 的目录并上传；机器离线时会等到它上线。'
    : holder ? '这个智能体的客户端版本较旧，上报里没有目录信息，升级客户端后才能上传文件。' : '选择来源智能体后，可以请它所在的机器上传 Skill 文件。';
}

function renderResourceFormFields() {
  const skill = $('resourceType').value === 'skill';
  const local = $('resourceTransport').value === 'stdio';
  $('resourceSkillFields').hidden = !skill;
  $('resourceMcpFields').hidden = skill;
  $('resourceCommandLabel').hidden = !local;
  $('resourceArgsLabel').hidden = !local;
  $('resourceUrlLabel').hidden = local;
  $('resourceHeadersLabel').hidden = local;
  // Skill 的名称就是目录名，短一些
  $('resourceName').maxLength = skill ? 100 : 200;
}

// resource：编辑已有的资源；capability：从上报的能力上架时带上的类型和名称，说明、定义和来源按它从能力清单里取
function openResourceModal(resource = null, capability = null) {
  const editing = Boolean(resource);
  const type = resource?.type || capability?.type || 'skill';
  const name = resource?.name || capability?.name || '';
  const content = resource?.content || {};
  const reported = capability ? dashboardCapabilities.find(item => item.type === type && item.name === name) : null;
  resourceFormHolders = editing ? resource.holders || [] : reported?.holders || [];
  $('resourceModalTitle').textContent = editing ? '编辑资源' : capability ? '上架到公共资源' : '新增资源';
  $('resourceId').value = resource?.id || '';
  $('resourceType').value = type;
  // 类型决定对应哪一项上报的能力，编辑和上架时不能再改
  $('resourceType').disabled = editing || Boolean(capability);
  $('resourceName').value = name;
  // 名称决定对应哪一项上报的能力，从能力上架时不再改
  $('resourceName').readOnly = Boolean(capability);
  $('resourceDescription').value = content.description || reported?.description || '';
  $('resourceInstall').value = content.install || '';
  $('resourceRepoUrl').value = content.repoUrl || '';
  const sourceIndex = resourceFormHolders.findIndex(holder => holder.hostname === content.source?.hostname && holder.agentKey === content.source?.agentKey);
  // 原来的来源已经不在候选里（比如那个智能体被删了）：不清掉，等待中的上传请求还要按它去找机器
  keptResourceSource = editing && sourceIndex < 0 ? content.source || null : null;
  renderResourceSourceOptions(sourceIndex >= 0 ? String(sourceIndex) : (!editing && resourceFormHolders.length ? '0' : ''));
  // 文件已经就绪或在等待上传时不再提供上传
  const files = content.files?.status || 'none';
  $('resourceUploadLabel').hidden = type !== 'skill' || files === 'ready' || files === 'pending';
  $('resourceUploadFiles').checked = type === 'skill' && Boolean(capability);
  syncResourceUploadOption();
  const mcp = editing ? content : reported?.definition || {};
  const remote = mcp.transport === 'http' || mcp.transport === 'sse';
  $('resourceTransport').value = remote ? mcp.transport : 'stdio';
  $('resourceCommand').value = mcp.command || '';
  $('resourceArgs').value = (mcp.args || []).join('\n');
  $('resourceUrl').value = mcp.url || '';
  $('resourceEnv').value = (mcp.env || []).join('\n');
  $('resourceHeaders').value = (mcp.headers || []).join('\n');
  renderResourceFormFields();
  $('resourceFormError').hidden = true;
  $('resourceModal').classList.add('open');
  $('resourceModal').setAttribute('aria-hidden', 'false');
  $('resourceName').focus();
}

function closeResourceModal() {
  $('resourceModal').classList.remove('open');
  $('resourceModal').setAttribute('aria-hidden', 'true');
}

// 手动新增时，改了类型或名称就对应到另一项上报的能力，来源候选要跟着换
function refreshResourceHolders() {
  if ($('resourceId').value) return;
  const type = $('resourceType').value;
  const name = $('resourceName').value.trim();
  const previous = selectedHolder(resourceFormHolders, $('resourceSource').value);
  resourceFormHolders = dashboardCapabilities.find(item => item.type === type && item.name === name)?.holders || [];
  const sameIndex = resourceFormHolders.findIndex(holder => holder.agentId === previous?.agentId);
  renderResourceSourceOptions(sameIndex >= 0 ? String(sameIndex) : resourceFormHolders.length ? '0' : '');
  syncResourceUploadOption();
}

async function saveResourceForm(event) {
  event.preventDefault();
  const id = $('resourceId').value;
  const type = $('resourceType').value;
  const name = $('resourceName').value.trim();
  const holder = selectedHolder(resourceFormHolders, $('resourceSource').value);
  const lines = value => value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
  const description = $('resourceDescription').value.trim();
  const install = $('resourceInstall').value.trim();
  const content = type === 'skill'
    ? {
      description, repoUrl: $('resourceRepoUrl').value.trim(), install,
      ...(holder ? { source: { hostname: holder.hostname, agentKey: holder.agentKey, agentName: holder.agentName, ...(holder.dir ? { dir: holder.dir } : {}) } } : keptResourceSource ? { source: keptResourceSource } : {})
    }
    : {
      description, install, transport: $('resourceTransport').value, command: $('resourceCommand').value.trim(), args: lines($('resourceArgs').value),
      url: $('resourceUrl').value.trim(), env: lines($('resourceEnv').value), headers: lines($('resourceHeaders').value)
    };
  const submitButton = event.submitter;
  if (submitButton) submitButton.disabled = true;
  try {
    const response = await apiFetch(id ? `/api/resources/${encodeURIComponent(id)}` : '/api/resources', {
      method: id ? 'PATCH' : 'POST', headers: JSON_HEADERS, body: JSON.stringify(id ? { name, content } : { name, type, scope: 'organization', content })
    });
    if (!response.ok) throw new Error((await response.json()).error || '资源保存失败');
    const saved = await response.json();
    // 勾选了上传：保存之后再请来源机器的客户端上传文件
    let uploadNote = '';
    if (type === 'skill' && !$('resourceUploadLabel').hidden && $('resourceUploadFiles').checked && holder) {
      const upload = await apiFetch(`/api/resources/${encodeURIComponent(saved.id)}/files/request`, {
        method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ hostname: holder.hostname, agentKey: holder.agentKey, agentName: holder.agentName, dir: holder.dir })
      });
      if (!upload.ok) uploadNote = (await upload.json().catch(() => ({}))).error || '上传请求没有发出';
    }
    closeResourceModal();
    await loadDashboard();
    if (uploadNote) alert(`资源已保存，但上传请求没有发出：${uploadNote}`);
    else await openResourceDetail(saved.id);
  } catch (error) {
    $('resourceFormError').hidden = false;
    $('resourceFormError').textContent = error.message;
  } finally {
    if (submitButton) submitButton.disabled = false;
  }
}

// 详情里“安装”这一块：选目标智能体，给出存放位置或配置片段
function installSectionMarkup(resource) {
  const install = resource.install || {};
  const targets = install.targets || [];
  const target = targets.find(item => item.agentKey === resourceInstallAgent) || targets[0];
  if (!target) return '';
  const options = targets.map(item => `<option value="${escapeHtml(item.agentKey)}"${item.agentKey === target.agentKey ? ' selected' : ''}>${escapeHtml(item.agentName)}</option>`).join('');
  const heading = `<h3>安装</h3><label class="install-target">目标智能体<select id="resourceInstallTarget">${options}</select></label>`;
  if (install.kind === 'skill') {
    return `<div class="detail-section" id="resourceInstallPanel">${heading}<div class="detail-field"><span>存放位置</span><strong>${escapeHtml(target.target)}</strong></div>${target.notes ? `<p class="form-hint">${escapeHtml(target.notes)}</p>` : ''}<p class="form-hint">${escapeHtml(install.steps)}</p>${install.archivePath ? '' : '<p class="form-hint">文件还没有上传，暂时不能下载。</p>'}</div>`;
  }
  const secrets = [...(install.definition?.env || []), ...(install.definition?.headers || [])];
  return `<div class="detail-section" id="resourceInstallPanel">${heading}<div class="detail-field"><span>配置位置</span><strong>${escapeHtml(target.target)}</strong></div><pre class="code-block">${escapeHtml(target.snippet)}</pre>${target.notes ? `<p class="form-hint">${escapeHtml(target.notes)}</p>` : ''}${secrets.length ? `<p class="form-hint">需要在本机填写：${escapeHtml(secrets.join('、'))}</p>` : ''}<div class="drawer-actions"><button class="agent-action" data-resource-copy="snippet">复制配置</button>${target.command ? `<button class="agent-action" data-resource-copy="command">复制命令</button>` : ''}</div></div>`;
}

function resourceDetailMarkup(resource) {
  const content = resource.content || {};
  const install = resource.install || {};
  const source = content.source || {};
  const holders = resource.holders || [];
  const isSkill = resource.type === 'skill';
  const basic = `<div class="detail-grid"><div class="detail-field"><span>类型</span><strong>${escapeHtml(resourceTypeLabel(resource.type))}</strong></div><div class="detail-field"><span>更新时间</span><strong>${escapeHtml(formatTime(resource.updated_at))}</strong></div>${isSkill && content.repoUrl ? `<div class="detail-field form-span-2"><span>仓库地址</span><strong>${escapeHtml(content.repoUrl)}</strong></div>` : ''}${isSkill && source.hostname ? `<div class="detail-field form-span-2"><span>来源</span><strong>${escapeHtml(`${source.agentName || '智能体'} @ ${source.hostname}${source.dir ? ` · ~/${source.dir}/${resource.name}` : ''}`)}</strong></div>` : ''}</div><p class="resource-description-full">${escapeHtml(content.description || '暂无说明')}</p>`;
  let uploadPanel = '';
  // 能上传文件的只有新版本客户端上报的技能（带目录信息）
  const uploaders = holders.map((holder, index) => ({ holder, index })).filter(item => item.holder.dir);
  const fileStatus = install.files?.status;
  if (isSkill && fileStatus !== 'ready' && uploaders.length) {
    const pending = fileStatus === 'pending';
    const failed = fileStatus === 'failed' ? `<p class="form-hint">上次上传失败：${escapeHtml(install.files.error || '原因未知')}</p>` : '';
    const options = uploaders.map(({ holder, index }) => {
      const current = holder.hostname === source.hostname && holder.agentKey === source.agentKey;
      return `<option value="${index}"${current ? ' selected' : ''}>${escapeHtml(holder.agentName)}${holder.online ? '' : '（离线）'}</option>`;
    }).join('');
    // 等待中的请求也能重新发：原来那台机器一直不在线时可以换一台，不会卡死
    uploadPanel = `<div class="detail-section"><h3>${pending ? '等待上传' : '上传文件'}</h3>${pending
      ? `<p class="form-hint">主服务已经请 ${escapeHtml(`${source.agentName || '来源机器'} @ ${source.hostname || ''}`)} 上传，那台机器上线后会在下一次上报时传进来。一直等不到时可以换一台机器。</p>`
      : ''}<label class="install-target">${pending ? '改请哪台机器上传' : '从哪台机器上传'}<select id="resourceUploadHolder">${options}</select></label><div class="drawer-actions"><button class="agent-action health" data-resource-upload="${escapeHtml(resource.id)}">${pending ? '重新请求上传' : '请求上传'}</button></div>${failed}</div>`;
  }
  const filesPanel = isSkill && install.files?.status === 'ready'
    ? `<div class="detail-section"><h3>文件（${Number(install.files.count) || 0} 个，${formatSize(install.files.size)}）</h3><details id="resourceFileDetails"><summary>查看文件列表</summary><div class="resource-file-list" id="resourceFileList">加载中…</div></details>${resourceSkillMarkdown.trim() ? `<details><summary>查看 SKILL.md</summary><pre class="code-block light">${escapeHtml(truncateText(resourceSkillMarkdown, 20000))}</pre></details>` : ''}</div>`
    : '';
  return `<div class="detail-section"><h3>基础信息</h3>${basic}</div><div class="detail-section"><h3>哪些智能体有</h3><div class="resource-holders">${holdersMarkup(holders, 100)}</div></div>${installSectionMarkup(resource)}${filesPanel}${uploadPanel}<div class="drawer-actions"><button class="agent-action" data-resource-edit="${escapeHtml(resource.id)}">编辑资源</button><button class="agent-action" data-resource-copy="prompt">复制给智能体的指令</button>${install.archivePath ? `<button class="agent-action health" data-resource-download="1">下载 Skill（zip）</button>` : ''}<button class="agent-action danger" data-resource-delete="${escapeHtml(resource.id)}">删除</button></div>`;
}

// 资源详情复用智能体详情的抽屉。keepScroll：定时刷新时保留滚动位置
async function openResourceDetail(resourceId, { keepScroll = false } = {}) {
  const scrollTop = keepScroll ? $('drawerContent').scrollTop : 0;
  // 定时刷新时保留用户在“从哪台机器上传”里选好的机器
  const uploadChoice = keepScroll ? $('resourceUploadHolder')?.value : '';
  const resource = await fetchJson(`/api/resources/${encodeURIComponent(resourceId)}`);
  const targets = resource.install?.targets || [];
  if (!targets.some(target => target.agentKey === resourceInstallAgent)) resourceInstallAgent = targets[0]?.agentKey || '';
  resourceDetail = resource;
  // 已上传的技能顺带取一份 SKILL.md，详情里可以直接看
  resourceSkillMarkdown = '';
  if (resource.install?.archivePath) {
    const response = await apiFetch(`/api/resources/${encodeURIComponent(resourceId)}/files?path=${encodeURIComponent('SKILL.md')}`);
    resourceSkillMarkdown = response.ok ? await response.text() : '';
  }
  $('drawerEyebrow').textContent = 'RESOURCE';
  $('agentDetailDrawer').classList.add('wide');
  $('drawerTitle').textContent = resource.name;
  $('drawerContent').innerHTML = resourceDetailMarkup(resource);
  const uploadSelect = $('resourceUploadHolder');
  if (uploadChoice && uploadSelect && [...uploadSelect.options].some(option => option.value === uploadChoice)) uploadSelect.value = uploadChoice;
  $('agentDetailDrawer').classList.add('open');
  $('agentDetailDrawer').setAttribute('aria-hidden', 'false');
  $('drawerContent').scrollTop = scrollTop;
}

// 可以直接发给智能体的一段话：告诉它从哪里下载、放到哪里
function resourceInstallPrompt(resource) {
  const install = resource.install || {};
  const target = (install.targets || []).find(item => item.agentKey === resourceInstallAgent) || install.targets?.[0];
  if (!target) return '';
  const note = resource.content?.install ? `说明：${resource.content.install}` : '';
  if (install.kind === 'skill') {
    return [
      `把 LiteFlow 公共资源里的 Skill「${resource.name}」安装到 ${target.agentName}：`,
      `1. 下载 ${location.origin}${install.archivePath}（请求头带 Authorization: Bearer <主服务的访问令牌>），得到一个 zip`,
      `2. 解压后把 ${resource.name} 目录放到 ${target.target}${target.notes ? `（${target.notes}）` : ''}`,
      note
    ].filter(Boolean).join('\n');
  }
  const secrets = [...(install.definition?.env || []), ...(install.definition?.headers || [])];
  return [
    `把 LiteFlow 公共资源里的 MCP 服务「${resource.name}」添加到 ${target.agentName}：`,
    `配置文件：${target.target}`,
    '把下面这一项合并进配置（已有的同名项先对比再覆盖）：',
    target.snippet,
    secrets.length ? `这些值需要在本机填写，请向我询问：${secrets.join('、')}` : '',
    note
  ].filter(Boolean).join('\n');
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 不是安全上下文或被拒绝时退回到下面的办法 */ }
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  const copied = document.execCommand('copy');
  area.remove();
  return copied;
}

// 下载接口需要带令牌，所以先取成二进制再交给浏览器保存
async function downloadResourceFile(url, filename) {
  const response = await apiFetch(url);
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '下载失败');
  const href = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10000);
}

// 抽屉里和资源有关的按钮。没有点在这些按钮上时什么都不做，智能体详情自己的按钮照旧
async function handleResourceDrawerAction(event) {
  const dataset = event.target.dataset;
  try {
    if (dataset.resourceEdit) {
      closeAgentDetail();
      openResourceModal(dashboardResources.find(resource => resource.id === dataset.resourceEdit) || resourceDetail);
    } else if (dataset.resourceDelete) {
      await deleteResource(dataset.resourceDelete);
    } else if (dataset.resourceDownload && resourceDetail?.install?.archivePath) {
      await downloadResourceFile(resourceDetail.install.archivePath, `${resourceDetail.name}.zip`);
    } else if (dataset.resourceCopy && resourceDetail) {
      const target = (resourceDetail.install?.targets || []).find(item => item.agentKey === resourceInstallAgent);
      const texts = { snippet: target?.snippet || '', command: target?.command || '', prompt: resourceInstallPrompt(resourceDetail) };
      if (!(await copyText(texts[dataset.resourceCopy] || ''))) alert('复制失败，请手动选择文本复制');
    } else if (dataset.resourceUpload && resourceDetail) {
      const holder = selectedHolder(resourceDetail.holders || [], $('resourceUploadHolder')?.value);
      if (!holder) return;
      const response = await apiFetch(`/api/resources/${encodeURIComponent(resourceDetail.id)}/files/request`, {
        method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ hostname: holder.hostname, agentKey: holder.agentKey, agentName: holder.agentName, dir: holder.dir })
      });
      if (!response.ok) alert((await response.json().catch(() => ({}))).error || '上传请求没有发出');
      await loadDashboard();
      await openResourceDetail(resourceDetail.id, { keepScroll: true });
    }
  } catch (error) {
    alert(error.message);
  }
}

// 事件监听统一在这里注册，由 app.js 在最后调用
function setupResourcesPage() {
  $('resourceTypeFilter').addEventListener('change', event => {
    activeResourceType = event.target.value;
    renderResourcesPage();
  });
  $('resourceSearch').addEventListener('input', event => {
    resourceSearchText = event.target.value;
    renderResourcesPage();
  });
  $('resourcesWorkspace').addEventListener('click', async event => {
    if (event.target.dataset.resourceDelete) {
      await deleteResource(event.target.dataset.resourceDelete);
      return;
    }
    const card = event.target.closest('[data-resource-id]');
    if (card) openResourceDetail(card.dataset.resourceId).catch(error => alert(error.message));
  });
  $('capabilityList').addEventListener('click', event => {
    if (event.target.dataset.promoteType) openResourceModal(null, { type: event.target.dataset.promoteType, name: event.target.dataset.promoteName });
  });
  $('resourcesList').addEventListener('click', event => {
    const item = event.target.closest('[data-resource-open]');
    if (!item) return;
    history.replaceState(null, '', '#resources-page');
    showMainSection('resources-page');
    openResourceDetail(item.dataset.resourceOpen).catch(error => alert(error.message));
  });
  $('addResourceButton').addEventListener('click', () => openResourceModal());
  $('closeResourceModal').addEventListener('click', closeResourceModal);
  $('cancelResourceButton').addEventListener('click', closeResourceModal);
  $('resourceSource').addEventListener('change', syncResourceUploadOption);
  $('resourceTransport').addEventListener('change', renderResourceFormFields);
  $('resourceType').addEventListener('change', () => {
    renderResourceFormFields();
    refreshResourceHolders();
  });
  $('resourceName').addEventListener('change', refreshResourceHolders);
  $('resourceForm').addEventListener('submit', saveResourceForm);
  $('closeDrawer').addEventListener('click', () => { resourceDetail = null; });
  $('drawerContent').addEventListener('change', event => {
    if (event.target.id !== 'resourceInstallTarget' || !resourceDetail) return;
    resourceInstallAgent = event.target.value;
    // 只重画安装这一块，不动正在看的其他内容
    $('resourceInstallPanel').outerHTML = installSectionMarkup(resourceDetail);
  });
  // 文件列表展开时才去取；toggle 事件不冒泡，所以在这里捕获
  $('drawerContent').addEventListener('toggle', async event => {
    const list = $('resourceFileList');
    if (event.target.id !== 'resourceFileDetails' || !event.target.open || !resourceDetail || !list || list.dataset.loaded) return;
    try {
      const response = await apiFetch(`/api/resources/${encodeURIComponent(resourceDetail.id)}/files`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '文件列表读取失败');
      list.dataset.loaded = '1';
      list.innerHTML = result.files.map(file => `<div>${escapeHtml(file.path)} <span class="resource-muted">（${formatSize(file.size)}）</span></div>`).join('');
    } catch (error) {
      list.textContent = error.message;
    }
  }, true);
}
