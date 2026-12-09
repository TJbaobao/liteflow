import { Router, json as expressJson, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { db } from '../database.js';
import {
  MAX_UPLOAD_REQUEST_BYTES, agentMcpItemSchema, agentSkillItemSchema, capabilityHolders, capabilityInventory,
  installOptions, isResourceType, listSkillFiles, normalizeReportedMcp, normalizeReportedSkill, parseResourceContent,
  pendingSkillUploads, prepareSkillUpload, readSkillFile, relativeDirSchema, removeSkillFiles, reportedMcpItem, reportedSkillItem,
  resourceNameError, skillFileState, skillSource, storeSkillFiles, withEmptyFileState, withUploadRequest, zipSkillFiles
} from '../resourceLibrary.js';
import { REQUIREMENT_STAGES, STAGE_KIND_LABELS, agentRoles, completeRequirement, defaultFlowRules, enterStage, flowRules, isRequirementStage, nextStageOf, recordEvent, requirementStageOf, ruleFor, saveFlowRules, stageOwner, taskEvents } from '../flow.js';

export const organizationRouter = Router();

export const FIXED_ROLE_NAMES = ['产品', '开发', '测试', '运维', '数据库工程师'] as const;

const roleSchema = z.object({
  name: z.enum(FIXED_ROLE_NAMES),
  description: z.string().default(''),
  permissions: z.array(z.string()).default([])
});

const agentSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  status: z.enum(['online', 'busy', 'offline', 'disabled']).default('offline'),
  roleId: z.string().nullable().optional(),
  // 智能体的全部角色。只传 roleId 时按主角色处理（旧版本的页面和客户端只传这一个）
  roleIds: z.array(z.string()).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  healthUrl: z.string().url().or(z.literal('')).default(''),
  isActive: z.boolean().default(false),
  probeMethod: z.enum(['GET', 'POST', 'HEAD']).default('GET'),
  probeHeaders: z.record(z.string(), z.string()).default({}),
  probeTimeoutMs: z.number().int().min(100).max(30000).default(5000),
  expectedStatus: z.number().int().min(100).max(599).default(200),
  skills: z.array(agentSkillItemSchema).default([]),
  mcpServers: z.array(agentMcpItemSchema).default([]),
  tokenUsage: z.object({ input: z.number().int().min(0).default(0), output: z.number().int().min(0).default(0), total: z.number().int().min(0).default(0) }).default({ input: 0, output: 0, total: 0 })
});

// 新建和编辑资源；类型在新建后不再改变
const resourceCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.string().trim().min(1).max(40),
  scope: z.enum(['organization', 'role', 'agent']).default('organization'),
  ownerAgentId: z.string().optional(),
  content: z.record(z.string(), z.unknown()).optional()
});
const resourcePatchSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  content: z.record(z.string(), z.unknown()).optional()
});
const skillUploadRequestSchema = z.object({
  hostname: z.string().trim().min(1).max(253),
  agentKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  agentName: z.string().max(80).default(''),
  dir: relativeDirSchema.optional()
});
const skillUploadSchema = skillUploadRequestSchema.omit({ agentName: true, dir: true }).extend({
  skill: z.string().min(1).max(200),
  // 条数和大小由资源库按具体上限检查，这里不设
  files: z.array(z.unknown())
});
const skillUploadFailureSchema = z.object({
  hostname: z.string().trim().min(1).max(253),
  error: z.string().min(1).max(500)
});

const taskSchema = z.object({
  title: z.string().min(1),
  description: z.string().default(''),
  status: z.enum(['pending', 'assigned', 'running', 'completed', 'failed', 'cancelled']).default('pending'),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  assigneeAgentId: z.string().nullable().optional(),
  roleId: z.string().nullable().optional(),
  payload: z.record(z.string(), z.unknown()).default({})
});

const workflowSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  definition: z.array(z.object({
    id: z.string().optional(),
    type: z.string(),
    agentId: z.string().optional(),
    roleId: z.string().optional(),
    resourceIds: z.array(z.string()).default([]),
    next: z.array(z.string()).default([])
  })).default([]),
  status: z.enum(['draft', 'active', 'paused', 'archived']).default('draft')
});

// 团队的资产：知识库、代码仓库等的地址。名称必填，其余选填；地址不限制格式，SSH 的仓库地址也能填
const teamAssetSchema = z.object({
  type: z.string().trim().max(30).default(''),
  name: z.string().trim().min(1).max(100),
  url: z.string().trim().max(500).default(''),
  description: z.string().trim().max(500).default('')
});
const MAX_TEAM_ASSETS = 50;

const teamSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  status: z.enum(['active', 'paused', 'archived']).default('active'),
  agentIds: z.array(z.string()).default([]),
  workflowIds: z.array(z.string()).default([]),
  assets: z.array(teamAssetSchema).max(MAX_TEAM_ASSETS).default([])
});

// 资产不合要求时的中文原因，页面上直接显示；没有问题时返回空字符串
function teamAssetError(body: unknown) {
  const parsed = teamSchema.safeParse(body);
  if (parsed.success) return '';
  const issue = parsed.error.issues.find(item => item.path[0] === 'assets');
  if (!issue) return '';
  const index = Number(issue.path[1]);
  const labels: Record<string, string> = { type: '类型', name: '名称', url: '地址', description: '说明' };
  const limits: Record<string, number> = { type: 30, name: 100, url: 500, description: 500 };
  const field = String(issue.path[2] ?? '');
  // 问题出在整个数组上：超过了数量，或者根本不是列表
  if (!labels[field]) return issue.code === 'too_big' ? `一个团队最多登记 ${MAX_TEAM_ASSETS} 项资产` : '团队资产需要是一个列表，每项包含类型、名称、地址和说明';
  if (issue.code === 'too_big') return `第 ${index + 1} 项资产的${labels[field]}太长（最多 ${limits[field]} 个字符）`;
  // 名称是空白或者根本没传，都算还没填；校验结果里分不出这两种，回到原始请求里看一眼
  const sent = Array.isArray((body as { assets?: unknown } | null)?.assets) ? ((body as { assets: unknown[] }).assets[index] ?? null) as Record<string, unknown> | null : null;
  if (field === 'name' && (issue.code === 'too_small' || sent?.name === undefined)) return `第 ${index + 1} 项资产还没有填名称`;
  return `第 ${index + 1} 项资产的${labels[field]}格式不正确`;
}

const heartbeatSchema = z.object({
  status: z.enum(['online', 'busy']).default('online'),
  metadata: z.record(z.string(), z.unknown()).optional()
});

// 客户端主动上报本机智能体：接收名称、版本、运行状态，以及技能和 MCP 服务（名称，可附带说明和安装定义）
const agentReportSchema = z.object({
  node: z.object({ hostname: z.string().min(1).max(253), platform: z.string().max(64).default('') }),
  agents: z.array(z.object({
    key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    name: z.string().min(1).max(80),
    version: z.string().max(64).default(''),
    path: z.string().max(1024).default(''),
    running: z.boolean().default(false),
    // 这台机器是否会让该智能体执行主服务下发的任务
    executable: z.boolean().default(false),
    // 技能和 MCP 服务：旧版本客户端只报名称字符串，新版本客户端附带说明和安装定义
    skills: z.array(reportedSkillItem).max(500).default([]),
    mcpServers: z.array(reportedMcpItem).max(500).default([])
  })).max(200)
});

const claimSchema = z.object({ hostname: z.string().min(1).max(253), agentId: z.string().min(1) });
const finishSchema = z.object({ status: z.enum(['completed', 'failed']), result: z.unknown().optional() });

function parseJson(text: string | null, fallback: unknown) {
  if (text == null) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

// 任务对外的形状：补上驼峰字段，payload 和 result 解析成对象
function taskResponse(task: any) {
  return { ...task, assigneeAgentId: task.assignee_agent_id, roleId: task.role_id, payload: parseJson(task.payload, {}), result: parseJson(task.result, null) };
}

const heartbeatStaleMs = Number(process.env.HEARTBEAT_STALE_MS);
const HEARTBEAT_STALE_MS = Number.isFinite(heartbeatStaleMs) && heartbeatStaleMs > 0 ? heartbeatStaleMs : 30000;

function id(prefix: string) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function parse<T>(schema: z.ZodType<T>, body: unknown, res: Response): T | undefined {
  const result = schema.safeParse(body);
  if (!result.success) {
    res.status(400).json({ error: 'Validation failed', details: result.error.flatten() });
    return;
  }
  return result.data;
}

function now() { return new Date().toISOString(); }

function parsePatch<T>(schema: z.ZodType<T>, body: unknown, res: Response): T | undefined {
  const result = schema.safeParse(body);
  if (!result.success) {
    res.status(400).json({ error: 'Validation failed', details: result.error.flatten() });
    return;
  }
  // partial() 仍会为缺省字段填入默认值，这里只保留请求中实际出现的字段
  const present = new Set(Object.keys((body ?? {}) as object));
  return Object.fromEntries(Object.entries(result.data as object).filter(([key]) => present.has(key))) as T;
}

function getMany<T>(table: string): T[] {
  return db.prepare(`SELECT * FROM ${table}`).all() as T[];
}

const insertAgent = db.prepare('INSERT INTO agents (id,name,description,status,role_id,role_ids,metadata,health_url,is_active,last_health_check,health_message,probe_method,probe_headers,probe_timeout_ms,expected_status,skills,mcp_servers,token_usage,health_status_code,health_latency_ms,created_at,updated_at) VALUES (@id,@name,@description,@status,@role_id,@role_ids,@metadata,@health_url,@is_active,@last_health_check,@health_message,@probe_method,@probe_headers,@probe_timeout_ms,@expected_status,@skills,@mcp_servers,@token_usage,@health_status_code,@health_latency_ms,@created_at,@updated_at)');

// 全部角色的 ID 到名称。列表接口一次取好传给每一条，免得每个智能体查一遍
function allRoleNames() {
  return new Map((db.prepare('SELECT id,name FROM roles').all() as Array<{ id: string; name: string }>).map(role => [role.id, role.name]));
}

function agentResponse(agent: any, includeProbeHeaders = false, roleNames = allRoleNames()) {
  const { probe_headers, ...rest } = agent;
  const heartbeatStale = Boolean(agent.last_heartbeat_at && Date.now() - Date.parse(agent.last_heartbeat_at) > HEARTBEAT_STALE_MS);
  // 一个智能体可以担任多个角色：roleIds 是全部角色，roleNames 和 role_name 是它们的名称，roleId 是主角色（第一个）
  const roleIds = agentRoles(agent);
  const names = roleIds.map(roleId => roleNames.get(roleId)).filter((name): name is string => Boolean(name));
  return {
    ...rest,
    role_name: names.join('、'),
    roleId: roleIds[0] ?? null,
    roleIds,
    roleNames: names,
    status: heartbeatStale ? 'offline' : agent.status,
    metadata: JSON.parse(agent.metadata || '{}'),
    healthUrl: agent.health_url,
    isActive: !heartbeatStale && Boolean(agent.is_active),
    probeMethod: agent.probe_method,
    probeHeaders: includeProbeHeaders ? JSON.parse(probe_headers || '{}') : {},
    probeTimeoutMs: agent.probe_timeout_ms,
    expectedStatus: agent.expected_status,
    lastHeartbeatAt: agent.last_heartbeat_at ?? null,
    skills: JSON.parse(agent.skills || '[]'),
    mcpServers: JSON.parse(agent.mcp_servers || '[]'),
    tokenUsage: JSON.parse(agent.token_usage || '{"input":0,"output":0,"total":0}')
  };
}

function currentTaskFor(agentId: string) {
  return db.prepare(`SELECT * FROM tasks WHERE assignee_agent_id=? AND status IN ('assigned','running') ORDER BY CASE WHEN status='running' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`).get(agentId) as any;
}

function stepReferenceError(definition: Array<{ agentId?: string | null; roleId?: string | null }>) {
  for (const [index, step] of definition.entries()) {
    if (step.agentId && !db.prepare('SELECT 1 FROM agents WHERE id=?').get(step.agentId)) return `Step ${index + 1}: agent not found: ${step.agentId}`;
    if (step.roleId && !db.prepare('SELECT 1 FROM roles WHERE id=?').get(step.roleId)) return `Step ${index + 1}: role not found: ${step.roleId}`;
  }
  return '';
}

organizationRouter.get('/health', (_req, res) => res.json({ status: 'ok', service: 'liteflow-agent-organizer' }));
organizationRouter.get('/overview', (_req, res) => {
  res.json({
    agents: db.prepare('SELECT COUNT(*) AS count FROM agents').get(),
    roles: db.prepare('SELECT COUNT(*) AS count FROM roles').get(),
    tasks: db.prepare('SELECT COUNT(*) AS count FROM tasks').get(),
    resources: db.prepare('SELECT COUNT(*) AS count FROM resources').get(),
    workflows: db.prepare('SELECT COUNT(*) AS count FROM workflows').get()
  });
});

organizationRouter.post('/roles', (req, res) => {
  const body = parse(roleSchema, req.body, res); if (!body) return;
  const existing = db.prepare('SELECT * FROM roles WHERE name=?').get(body.name) as any;
  if (existing) {
    return res.json({ ...existing, permissions: JSON.parse(existing.permissions) });
  }
  const value = { id: id('role'), name: body.name, description: body.description, permissions: JSON.stringify(body.permissions), created_at: now() };
  db.prepare('INSERT INTO roles (id,name,description,permissions,created_at) VALUES (@id,@name,@description,@permissions,@created_at)').run(value);
  res.status(201).json({ ...value, permissions: body.permissions });
});
organizationRouter.get('/roles', (_req, res) => res.json(getMany<any>('roles').map(r => ({ ...r, permissions: JSON.parse(r.permissions) }))));
organizationRouter.put('/roles/:id', (req, res) => {
  const body = parse(roleSchema, req.body, res); if (!body) return;
  const existing = db.prepare('SELECT id FROM roles WHERE id=?').get(req.params.id) as { id: string } | undefined;
  if (!existing) return res.status(404).json({ error: 'Role not found' });
  if (!FIXED_ROLE_NAMES.includes(body.name)) return res.status(400).json({ error: 'Only fixed organization roles are allowed' });
  const result = db.prepare('UPDATE roles SET name=?,description=?,permissions=? WHERE id=?').run(body.name, body.description, JSON.stringify(body.permissions), req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Role not found' });
  res.json({ id: req.params.id, ...body });
});
organizationRouter.delete('/roles/:id', (req, res) => {
  const existing = db.prepare('SELECT id FROM roles WHERE id=?').get(req.params.id) as { id: string } | undefined;
  if (!existing) return res.status(404).json({ error: 'Role not found' });
  return res.status(409).json({ error: 'Fixed organization roles cannot be deleted' });
});

organizationRouter.post('/agents', (req, res) => {
  const body = parse(agentSchema, req.body, res); if (!body) return;
  // 没传 roleIds 时按主角色 roleId 处理
  const roleIds = [...new Set((body.roleIds ?? (body.roleId ? [body.roleId] : [])).filter(Boolean))];
  for (const roleId of roleIds) {
    if (!db.prepare('SELECT 1 FROM roles WHERE id=?').get(roleId)) return res.status(404).json({ error: 'Role not found' });
  }
  const timestamp = now();
  const value = { id: id('agent'), name: body.name, description: body.description, status: body.status, role_id: roleIds[0] ?? null, role_ids: JSON.stringify(roleIds), metadata: JSON.stringify(body.metadata), health_url: body.healthUrl, is_active: body.isActive ? 1 : 0, last_health_check: null, health_message: '', last_heartbeat_at: null, probe_method: body.probeMethod, probe_headers: JSON.stringify(body.probeHeaders), probe_timeout_ms: body.probeTimeoutMs, expected_status: body.expectedStatus, skills: JSON.stringify(body.skills), mcp_servers: JSON.stringify(body.mcpServers), token_usage: JSON.stringify(body.tokenUsage), health_status_code: null, health_latency_ms: null, created_at: timestamp, updated_at: timestamp };
  insertAgent.run(value);
  res.status(201).json(agentResponse(value, true));
});
function reportDescription(name: unknown, version: unknown, platform: unknown) {
  const nameText = typeof name === 'string' ? name : '';
  const versionText = typeof version === 'string' ? version.trim() : '';
  const platformText = typeof platform === 'string' ? platform.trim() : '';
  return `本机智能体 · ${nameText}${versionText ? ` ${versionText}` : ''}${platformText ? ` · ${platformText}` : ''}`;
}

// 客户端主动上报本机智能体：按“主机名:标识”新增或更新，只覆盖上报的字段
organizationRouter.post('/agents/report', (req, res) => {
  const body = parse(agentReportSchema, req.body, res); if (!body) return;
  const timestamp = now();
  const prefix = `${body.node.hostname}:`;
  const reportedKeys = new Set(body.agents.map(agent => prefix + agent.key));
  let missing = 0;
  db.transaction(() => {
    for (const agent of body.agents) {
      const skills = JSON.stringify(agent.skills.map(normalizeReportedSkill));
      const mcpServers = JSON.stringify(agent.mcpServers.map(normalizeReportedMcp));
      const metadata = JSON.stringify({ source: 'report', agentName: agent.name, agentKey: agent.key, version: agent.version, path: agent.path, hostname: body.node.hostname, platform: body.node.platform, canExecute: agent.executable });
      const existing = db.prepare('SELECT id,description,metadata FROM agents WHERE report_key=?').get(prefix + agent.key) as { id: string; description: string; metadata: string } | undefined;
      if (existing) {
        let previous: any = {};
        try { previous = JSON.parse(existing.metadata || '{}'); } catch { previous = {}; }
        // 描述没在页面上改过时，跟着上报的版本一起更新
        const description = previous.source === 'report' && existing.description === reportDescription(previous.agentName, previous.version, previous.platform) ? reportDescription(agent.name, agent.version, body.node.platform) : existing.description;
        db.prepare("UPDATE agents SET description=?,status=CASE WHEN status='disabled' THEN status ELSE ? END,is_active=?,skills=?,mcp_servers=?,metadata=?,last_heartbeat_at=?,updated_at=? WHERE id=?").run(description, agent.running ? 'online' : 'offline', agent.running ? 1 : 0, skills, mcpServers, metadata, timestamp, timestamp, existing.id);
        continue;
      }
      const agentId = id('agent');
      insertAgent.run({ id: agentId, name: `${agent.name}@${body.node.hostname}`, description: reportDescription(agent.name, agent.version, body.node.platform), status: 'offline', role_id: null, role_ids: '[]', metadata, health_url: '', is_active: 0, last_health_check: null, health_message: '', probe_method: 'GET', probe_headers: '{}', probe_timeout_ms: 5000, expected_status: 200, skills, mcp_servers: mcpServers, token_usage: '{"input":0,"output":0,"total":0}', health_status_code: null, health_latency_ms: null, created_at: timestamp, updated_at: timestamp });
      db.prepare('UPDATE agents SET status=?,is_active=?,report_key=?,last_heartbeat_at=? WHERE id=?').run(agent.running ? 'online' : 'offline', agent.running ? 1 : 0, prefix + agent.key, timestamp, agentId);
    }
    // 这台主机本次没有再上报的智能体：保留记录，置为离线且不活跃
    for (const row of db.prepare('SELECT id,report_key FROM agents WHERE report_key IS NOT NULL').all() as Array<{ id: string; report_key: string }>) {
      if (!row.report_key.startsWith(prefix) || reportedKeys.has(row.report_key)) continue;
      db.prepare("UPDATE agents SET status=CASE WHEN status='disabled' THEN status ELSE 'offline' END,is_active=0,last_heartbeat_at=NULL,updated_at=? WHERE id=?").run(timestamp, row.id);
      missing += 1;
    }
  })();
  // 有技能资源在等待这台主机上传文件时，客户端会在这次响应里收到请求
  res.json({ node: body.node.hostname, reported: body.agents.length, offline: missing, uploads: pendingSkillUploads(getMany<any>('resources'), body.node.hostname) });
});
organizationRouter.get('/agents', (req, res) => {
  // 按角色筛选时，担任这个角色的智能体都算
  const roleId = String(req.query.roleId ?? '');
  const rows = (db.prepare('SELECT * FROM agents').all() as any[]).filter(agent => !roleId || agentRoles(agent).includes(roleId));
  const roleNames = allRoleNames();
  res.json(rows.map(a => ({ ...agentResponse(a, false, roleNames), currentTaskId: currentTaskFor(a.id)?.id ?? null })));
});
organizationRouter.get('/agents/:id', (req, res) => {
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(req.params.id) as any;
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const currentTask = currentTaskFor(agent.id);
  res.json({ ...agentResponse(agent, true), currentTask: currentTask ? { ...currentTask, payload: JSON.parse(currentTask.payload || '{}') } : null });
});
organizationRouter.patch('/agents/:id', (req, res) => {
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(req.params.id) as any;
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const patch = parsePatch(agentSchema.partial(), req.body, res); if (!patch) return;
  // 传了 roleIds 就整体替换。只传 roleId（旧版本的页面和客户端只传这一个）时只换主角色、其余角色保留；清空主角色等于清空全部角色
  const currentRoles = agentRoles(agent);
  const roleIds = patch.roleIds !== undefined
    ? [...new Set((patch.roleIds ?? []).filter(Boolean))]
    : patch.roleId === undefined ? currentRoles : patch.roleId ? [patch.roleId, ...currentRoles.filter(item => item !== patch.roleId)] : [];
  for (const roleId of roleIds) {
    if (!db.prepare('SELECT 1 FROM roles WHERE id=?').get(roleId)) return res.status(404).json({ error: 'Role not found' });
  }
  const next = {
    name: patch.name ?? agent.name,
    description: patch.description ?? agent.description,
    status: patch.status ?? agent.status,
    role_id: roleIds[0] ?? null,
    role_ids: JSON.stringify(roleIds),
    metadata: patch.metadata === undefined ? agent.metadata : JSON.stringify(patch.metadata),
    health_url: patch.healthUrl ?? agent.health_url,
    is_active: patch.isActive === undefined ? agent.is_active : (patch.isActive ? 1 : 0),
    probe_method: patch.probeMethod ?? agent.probe_method,
    probe_headers: patch.probeHeaders === undefined ? agent.probe_headers : JSON.stringify(patch.probeHeaders),
    probe_timeout_ms: patch.probeTimeoutMs ?? agent.probe_timeout_ms,
    expected_status: patch.expectedStatus ?? agent.expected_status,
    skills: patch.skills === undefined ? agent.skills : JSON.stringify(patch.skills),
    mcp_servers: patch.mcpServers === undefined ? agent.mcp_servers : JSON.stringify(patch.mcpServers),
    token_usage: patch.tokenUsage === undefined ? agent.token_usage : JSON.stringify(patch.tokenUsage),
    updated_at: now(),
    id: agent.id
  };
  db.prepare('UPDATE agents SET name=@name,description=@description,status=@status,role_id=@role_id,role_ids=@role_ids,metadata=@metadata,health_url=@health_url,is_active=@is_active,probe_method=@probe_method,probe_headers=@probe_headers,probe_timeout_ms=@probe_timeout_ms,expected_status=@expected_status,skills=@skills,mcp_servers=@mcp_servers,token_usage=@token_usage,updated_at=@updated_at WHERE id=@id').run(next);
  res.json(agentResponse({ ...agent, ...next }, true));
});
organizationRouter.post('/agents/:id/health', async (req, res) => {
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(req.params.id) as any;
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  if (!agent.health_url) return res.status(400).json({ error: 'Agent has no target URL' });
  const started = Date.now();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), agent.probe_timeout_ms || 5000);
    let probeHeaders: Record<string, string> = {};
    try { probeHeaders = JSON.parse(agent.probe_headers || '{}'); } catch { probeHeaders = {}; }
    const response = await fetch(agent.health_url, {
      method: agent.probe_method || 'GET',
      headers: probeHeaders,
      signal: controller.signal
    });
    clearTimeout(timeout);
    const latencyMs = Date.now() - started;
    const expectedStatus = agent.expected_status || 200;
    const healthy = response.status === expectedStatus;
    const message = `${response.status} ${response.statusText || 'OK'} · ${latencyMs}ms`;
    const checkedAt = now();
    db.prepare('UPDATE agents SET is_active=?,last_health_check=?,health_message=?,health_status_code=?,health_latency_ms=?,updated_at=? WHERE id=?').run(healthy ? 1 : 0, checkedAt, message, response.status, latencyMs, checkedAt, agent.id);
    res.json({ agentId: agent.id, healthy, statusCode: response.status, expectedStatus, latencyMs, message, checkedAt });
  } catch (error) {
    const checkedAt = now();
    const latencyMs = Date.now() - started;
    const message = error instanceof Error ? error.message : 'Health probe failed';
    db.prepare('UPDATE agents SET is_active=0,last_health_check=?,health_message=?,health_status_code=?,health_latency_ms=?,updated_at=? WHERE id=?').run(checkedAt, message, null, latencyMs, checkedAt, agent.id);
    res.json({ agentId: agent.id, healthy: false, statusCode: null, expectedStatus: agent.expected_status || 200, latencyMs, message, checkedAt });
  }
});
organizationRouter.post('/agents/:id/heartbeat', (req, res) => {
  const agent = db.prepare('SELECT id,status FROM agents WHERE id=?').get(req.params.id) as { id: string; status: string } | undefined;
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const body = heartbeatSchema.safeParse(req.body ?? {});
  if (!body.success) return res.status(400).json({ error: 'Validation failed', details: body.error.flatten() });
  const status = agent.status === 'disabled' ? 'disabled' : body.data.status;
  const timestamp = now();
  db.prepare("UPDATE agents SET status=?,metadata=COALESCE(?,metadata),last_heartbeat_at=?,updated_at=? WHERE id=?").run(status, body.data.metadata ? JSON.stringify(body.data.metadata) : null, timestamp, timestamp, agent.id);
  res.json({ agentId: agent.id, status, heartbeatAt: timestamp });
});

organizationRouter.delete('/agents/:id', (req, res) => { db.prepare('DELETE FROM agents WHERE id=?').run(req.params.id); res.status(204).send(); });

// “谁有”要按全部智能体上报的技能和 MCP 匹配，一次请求里只查一遍
function capabilityAgents() {
  return db.prepare('SELECT id,name,status,metadata,skills,mcp_servers FROM agents').all() as any[];
}
function getResource(id: string) {
  return db.prepare('SELECT * FROM resources WHERE id=?').get(id) as any;
}
function saveResourceContent(id: string, content: Record<string, unknown>) {
  db.prepare('UPDATE resources SET content=?,updated_at=? WHERE id=?').run(JSON.stringify(content), now(), id);
}
function resourceResponse(row: any, agents = capabilityAgents(), detail = false) {
  const content = parseJson(row.content, {});
  return {
    ...row,
    ownerAgentId: row.owner_agent_id ?? null,
    content,
    holders: capabilityHolders(row.type, row.name, agents),
    ...(detail ? { install: installOptions({ id: row.id, type: row.type, name: row.name, content }) } : {})
  };
}
// 技能和 MCP 服务按名称对应各智能体上报的能力，所以同一类型里名称不能重复
function duplicateResourceError(type: string, name: string, exceptId = '') {
  if (!isResourceType(type)) return '';
  const existing = db.prepare('SELECT id FROM resources WHERE type=? AND name=?').get(type, name) as { id: string } | undefined;
  return existing && existing.id !== exceptId ? `同名${type === 'skill' ? ' Skill' : ' MCP 服务'}已经存在` : '';
}
// 只有处于“等待上传”、且来源就是这台主机的技能资源才接受上传结果
function awaitingUpload(row: any, hostname: unknown) {
  const content = parseJson(row.content, {});
  const state = skillFileState(content);
  return row.type === 'skill' && state.status === 'pending' && skillSource(content).hostname === hostname ? { content, state } : null;
}

// 各机器上报的全部技能和 MCP，按名称合并；已经上架的带着资源 id
organizationRouter.get('/capabilities', (_req, res) => {
  res.json(capabilityInventory(capabilityAgents(), getMany<any>('resources')));
});

organizationRouter.post('/resources', (req, res) => {
  const body = parse(resourceCreateSchema, req.body, res); if (!body) return;
  const nameError = resourceNameError(body.type, body.name);
  if (nameError) return res.status(400).json({ error: nameError });
  const duplicateError = duplicateResourceError(body.type, body.name);
  if (duplicateError) return res.status(409).json({ error: duplicateError });
  const parsed = parseResourceContent(body.type, body.content);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  // 归属智能体留空时存成 NULL，空字符串会违反外键
  const ownerAgentId = body.ownerAgentId || null;
  if (ownerAgentId && !db.prepare('SELECT 1 FROM agents WHERE id=?').get(ownerAgentId)) return res.status(404).json({ error: 'Owner agent not found' });
  const timestamp = now();
  const value = { id: id('resource'), name: body.name, type: body.type, scope: body.scope, owner_agent_id: ownerAgentId, content: JSON.stringify(body.type === 'skill' ? withEmptyFileState(parsed.content) : parsed.content), created_at: timestamp, updated_at: timestamp };
  db.prepare('INSERT INTO resources (id,name,type,scope,owner_agent_id,content,created_at,updated_at) VALUES (@id,@name,@type,@scope,@owner_agent_id,@content,@created_at,@updated_at)').run(value);
  res.status(201).json(resourceResponse(getResource(value.id)));
});
organizationRouter.get('/resources', (req, res) => {
  const clauses: string[] = []; const params: string[] = [];
  if (req.query.scope) { clauses.push('scope=?'); params.push(String(req.query.scope)); }
  if (req.query.ownerAgentId) { clauses.push('owner_agent_id=?'); params.push(String(req.query.ownerAgentId)); }
  if (req.query.type) { clauses.push('type=?'); params.push(String(req.query.type)); }
  const rows = db.prepare(`SELECT * FROM resources${clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''} ORDER BY updated_at DESC`).all(...params) as any[];
  const agents = capabilityAgents();
  res.json(rows.map(row => resourceResponse(row, agents)));
});
organizationRouter.get('/resources/:id', (req, res) => {
  const row = getResource(req.params.id);
  if (!row) return res.status(404).json({ error: 'Resource not found' });
  res.json(resourceResponse(row, undefined, true));
});
organizationRouter.patch('/resources/:id', (req, res) => {
  const row = getResource(req.params.id);
  if (!row) return res.status(404).json({ error: 'Resource not found' });
  const body = parse(resourcePatchSchema, req.body, res); if (!body) return;
  const name = body.name ?? row.name;
  const nameError = resourceNameError(row.type, name);
  if (nameError) return res.status(400).json({ error: nameError });
  const duplicateError = duplicateResourceError(row.type, name, row.id);
  if (duplicateError) return res.status(409).json({ error: duplicateError });
  const parsed = parseResourceContent(row.type, body.content ?? parseJson(row.content, {}));
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  // 技能的文件状态只随客户端上传变化，不采用请求里的值
  const content = row.type === 'skill' ? { ...parsed.content, files: skillFileState(parseJson(row.content, {})) } : parsed.content;
  db.prepare('UPDATE resources SET name=?,content=?,updated_at=? WHERE id=?').run(name, JSON.stringify(content), now(), row.id);
  res.json(resourceResponse(getResource(row.id), undefined, true));
});
organizationRouter.delete('/resources/:id', (req, res) => {
  const row = getResource(req.params.id);
  db.prepare('DELETE FROM resources WHERE id=?').run(req.params.id);
  // 已上传的技能文件跟着资源一起删除
  if (row?.type === 'skill') removeSkillFiles(req.params.id);
  res.status(204).send();
});

// 请某台机器的客户端上传技能文件：这台机器下次上报时会在响应里收到请求
organizationRouter.post('/resources/:id/files/request', (req, res) => {
  const row = getResource(req.params.id);
  if (!row) return res.status(404).json({ error: 'Resource not found' });
  if (row.type !== 'skill') return res.status(400).json({ error: '只有 Skill 可以上传文件' });
  const body = parse(skillUploadRequestSchema, req.body, res); if (!body) return;
  const content = parseJson(row.content, {});
  // 文件已经在了就不再接受请求：请求会把状态改回等待，已上传的文件在页面上反而不能下载。要更新文件时删掉资源重新上架
  if (skillFileState(content).status === 'ready') return res.status(400).json({ error: '文件已经上传过了；需要更新文件时，删除这个资源后重新上架' });
  saveResourceContent(row.id, withUploadRequest(content, body, now()));
  res.json(resourceResponse(getResource(row.id), undefined, true));
});
organizationRouter.post('/resources/:id/files', (req, res, next) => {
  // 这个路径不经过全局的 JSON 解析（见 index.ts），请求体的上限在这里单独设置
  if (Number(req.headers['content-length'] || 0) > MAX_UPLOAD_REQUEST_BYTES) return res.status(413).json({ error: '上传的文件总大小超过上限' });
  expressJson({ limit: MAX_UPLOAD_REQUEST_BYTES })(req, res, (error?: unknown) => {
    if (!error) return next();
    const tooLarge = (error as { status?: number }).status === 413;
    res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? '上传的文件总大小超过上限' : '上传的内容不是有效的 JSON' });
  });
}, (req, res) => {
  const row = getResource(req.params.id);
  if (!row) return res.status(404).json({ error: 'Resource not found' });
  const body = parse(skillUploadSchema, req.body, res); if (!body) return;
  const waiting = awaitingUpload(row, body.hostname);
  if (!waiting) return res.status(409).json({ error: '这个资源当前没有等待这台主机上传文件' });
  const upload = prepareSkillUpload(body.files);
  // 上传内容不合要求时不再重试，把原因记在资源上，页面可以换一台机器重新上传
  if (upload.error) {
    saveResourceContent(row.id, { ...waiting.content, files: { ...waiting.state, status: 'failed', error: upload.error } });
    return res.status(400).json({ error: upload.error });
  }
  try {
    storeSkillFiles(row.id, upload.entries);
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: '文件写入失败' });
  }
  saveResourceContent(row.id, { ...waiting.content, files: { ...waiting.state, status: 'ready', count: upload.entries.length, size: upload.entries.reduce((sum, entry) => sum + entry.data.length, 0), error: '', uploadedFrom: body.hostname, uploadedAt: now() } });
  res.json({ resourceId: row.id, count: upload.entries.length });
});
// 客户端找不到技能目录等情况：回报原因，主服务不再重复请求
organizationRouter.post('/resources/:id/files/failed', (req, res) => {
  const row = getResource(req.params.id);
  if (!row) return res.status(404).json({ error: 'Resource not found' });
  const body = parse(skillUploadFailureSchema, req.body, res); if (!body) return;
  const waiting = awaitingUpload(row, body.hostname);
  if (!waiting) return res.status(409).json({ error: '这个资源当前没有等待这台主机上传文件' });
  saveResourceContent(row.id, { ...waiting.content, files: { ...waiting.state, status: 'failed', error: body.error } });
  res.json({ resourceId: row.id });
});
// 不带 path 时列出已上传的文件，带 path 时返回这一个文件
organizationRouter.get('/resources/:id/files', (req, res) => {
  const row = getResource(req.params.id);
  if (!row) return res.status(404).json({ error: 'Resource not found' });
  if (req.query.path === undefined) {
    const files = listSkillFiles(row.id);
    if (!files) return res.status(404).json({ error: '这个资源还没有上传文件' });
    return res.json({ files, ...skillFileState(parseJson(row.content, {})) });
  }
  const file = readSkillFile(row.id, req.query.path);
  if (!file) return res.status(404).json({ error: 'File not found' });
  // 文件来自其他机器，一律当作附件返回，不在浏览器里当页面执行
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.entry.path.split('/').pop() || 'file')}`);
  res.send(file.data);
});
organizationRouter.get('/resources/:id/archive', (req, res) => {
  const row = getResource(req.params.id);
  if (!row) return res.status(404).json({ error: 'Resource not found' });
  const archive = zipSkillFiles(row.id, row.name);
  if (!archive) return res.status(404).json({ error: '这个资源还没有上传文件' });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${row.name.replace(/[^A-Za-z0-9._-]/g, '_') || 'skill'}.zip"; filename*=UTF-8''${encodeURIComponent(`${row.name}.zip`)}`);
  res.send(archive);
});

organizationRouter.post('/tasks', (req, res) => {
  const body = parse(taskSchema, req.body, res); if (!body) return;
  if (body.assigneeAgentId && !db.prepare('SELECT 1 FROM agents WHERE id=?').get(body.assigneeAgentId)) return res.status(404).json({ error: 'Assignee agent not found' });
  if (body.roleId && !db.prepare('SELECT 1 FROM roles WHERE id=?').get(body.roleId)) return res.status(404).json({ error: 'Role not found' });
  const timestamp = now();
  const value = { id: id('task'), title: body.title, description: body.description, status: body.status, priority: body.priority, assignee_agent_id: body.assigneeAgentId || null, role_id: body.roleId || null, payload: JSON.stringify(body.payload), result: null, created_at: timestamp, updated_at: timestamp };
  db.transaction(() => {
    db.prepare('INSERT INTO tasks (id,title,description,status,priority,assignee_agent_id,role_id,payload,result,created_at,updated_at) VALUES (@id,@title,@description,@status,@priority,@assignee_agent_id,@role_id,@payload,@result,@created_at,@updated_at)').run(value);
    // 新建的需求在流转记录里从“进入第一个阶段”开始
    const stage = requirementStageOf({ payload: body.payload });
    if (!stage) return;
    const assignee = body.assigneeAgentId ? db.prepare('SELECT id,name FROM agents WHERE id=?').get(body.assigneeAgentId) as { id: string; name: string } | undefined : undefined;
    recordEvent({ taskId: value.id, type: 'enter', stage, source: 'user', agent: assignee ?? null, note: '新建需求' });
  })();
  res.status(201).json({ ...value, assigneeAgentId: value.assignee_agent_id, roleId: value.role_id, payload: body.payload });
});
organizationRouter.get('/tasks', (req, res) => {
  let sql = 'SELECT t.*, a.name AS assignee_name, r.name AS role_name FROM tasks t LEFT JOIN agents a ON a.id=t.assignee_agent_id LEFT JOIN roles r ON r.id=t.role_id';
  const clauses: string[] = []; const params: unknown[] = [];
  if (req.query.status) { clauses.push('t.status=?'); params.push(req.query.status); }
  if (req.query.assigneeAgentId) { clauses.push('t.assignee_agent_id=?'); params.push(req.query.assigneeAgentId); }
  if (req.query.roleId) { clauses.push('t.role_id=?'); params.push(req.query.roleId); }
  if (clauses.length) sql += ' WHERE ' + clauses.join(' AND ');
  sql += ' ORDER BY t.created_at DESC';
  const rows = db.prepare(sql).all(...params) as any[];
  res.json(rows.map(taskResponse));
});
organizationRouter.get('/tasks/:id', (req, res) => {
  const task = db.prepare('SELECT t.*, a.name AS assignee_name, r.name AS role_name FROM tasks t LEFT JOIN agents a ON a.id=t.assignee_agent_id LEFT JOIN roles r ON r.id=t.role_id WHERE t.id=?').get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  // 流转记录只有详情带：列表每 15 秒刷新一次，带上全部记录太重
  res.json({ ...taskResponse(task), events: taskEvents(String(req.params.id)) });
});
organizationRouter.patch('/tasks/:id', (req, res) => {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id) as any;
  if (!task) return res.status(404).json({ error: 'Task not found' });
  const patch = parsePatch(taskSchema.partial().extend({ result: z.unknown().optional() }), req.body, res); if (!patch) return;
  // 智能体补报上一轮的执行结果时（完成上报没收到回应时的重试），这条需求可能已经排到了下一阶段，旧结果不能再写回去
  if (patch.result && typeof patch.result === 'object' && (patch.result as { status?: unknown }).status !== 'aborted' && (task.status === 'assigned' || task.status === 'running')) delete patch.result;
  if (patch.assigneeAgentId && !db.prepare('SELECT 1 FROM agents WHERE id=?').get(patch.assigneeAgentId)) return res.status(404).json({ error: 'Assignee agent not found' });
  if (patch.roleId && !db.prepare('SELECT 1 FROM roles WHERE id=?').get(patch.roleId)) return res.status(404).json({ error: 'Role not found' });
  const next = {
    title: patch.title ?? task.title,
    description: patch.description ?? task.description,
    status: patch.status ?? task.status,
    priority: patch.priority ?? task.priority,
    assignee_agent_id: patch.assigneeAgentId === undefined ? task.assignee_agent_id : patch.assigneeAgentId || null,
    role_id: patch.roleId === undefined ? task.role_id : patch.roleId || null,
    payload: patch.payload === undefined ? task.payload : JSON.stringify(patch.payload),
    result: patch.result === undefined ? task.result : JSON.stringify(patch.result),
    updated_at: now(),
    id: task.id
  };
  db.prepare('UPDATE tasks SET title=@title,description=@description,status=@status,priority=@priority,assignee_agent_id=@assignee_agent_id,role_id=@role_id,payload=@payload,result=@result,updated_at=@updated_at WHERE id=@id').run(next);
  res.json(db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id));
});

// 领取任务：把这台主机的智能体名下最早的一条待执行任务改成执行中，同一条任务只会被领到一次
organizationRouter.post('/tasks/claim', (req, res) => {
  const body = parse(claimSchema, req.body, res); if (!body) return;
  const prefix = `${body.hostname}:`;
  const agentIds = [body.agentId];
  for (const row of db.prepare('SELECT id,report_key FROM agents WHERE report_key IS NOT NULL').all() as Array<{ id: string; report_key: string }>) {
    if (row.report_key.startsWith(prefix)) agentIds.push(row.id);
  }
  const outcome = db.transaction(() => {
    const task = db.prepare(`SELECT * FROM tasks WHERE status='assigned' AND assignee_agent_id IN (${agentIds.map(() => '?').join(',')}) ORDER BY created_at ASC LIMIT 1`).get(...agentIds) as any;
    if (!task) return null;
    const claimed = db.prepare("UPDATE tasks SET status='running',result=NULL,updated_at=? WHERE id=? AND status='assigned'").run(now(), task.id);
    if (claimed.changes !== 1) return null;
    const assignee = db.prepare('SELECT report_key FROM agents WHERE id=?').get(task.assignee_agent_id) as { report_key: string | null } | undefined;
    return { task: { ...task, status: 'running', result: null }, agentKey: assignee?.report_key?.startsWith(prefix) ? assignee.report_key.slice(prefix.length) : null };
  })();
  if (!outcome) return res.json({ task: null });
  const task = taskResponse(outcome.task);
  // 需求任务带着所属团队时，把这个团队的说明和资产一并交给执行的智能体。只放在下发的内容里，不改任务本身
  const teamId = task.payload?.teamId;
  if (typeof teamId === 'string' && teamId) {
    const team = db.prepare('SELECT name,description,assets FROM teams WHERE id=?').get(teamId) as { name: string; description: string; assets: string } | undefined;
    if (team) task.payload.team = { name: team.name, description: team.description, assets: teamAssets(team.assets) };
  }
  // 需求在哪个阶段、这个阶段要做什么、前面阶段的执行结果，也一并交给执行的智能体。每条结论只带前一部分，完整的在页面上看
  const stage = requirementStageOf({ payload: outcome.task.payload });
  if (stage) {
    task.payload.flow = {
      instruction: ruleFor(stage)?.instruction || '',
      runs: (taskEvents(task.id) as any[]).filter(event => event.type === 'run').map(event => ({ stage: event.stage, agentName: event.agentName, status: event.status, at: event.createdAt, summary: String(event.summary).slice(0, 2000) }))
    };
  }
  res.json({ task, agentKey: outcome.agentKey });
});

// 完成上报：只在任务仍是执行中时生效，避免覆盖页面上的挂起和改派
organizationRouter.post('/tasks/:id/finish', (req, res) => {
  const task = db.prepare('SELECT id,status,result FROM tasks WHERE id=?').get(req.params.id) as { id: string; status: string; result: string | null } | undefined;
  if (!task) return res.status(404).json({ error: 'Task not found' });
  const body = parse(finishSchema, req.body, res); if (!body) return;
  // 需求的一次执行：记下这一笔。执行结果和记录在同一个事务里
  const finished = db.transaction(() => {
    const updated = db.prepare("UPDATE tasks SET status=?,result=?,updated_at=? WHERE id=? AND status='running'").run(body.status, body.result === undefined ? task.result : JSON.stringify(body.result), now(), task.id);
    if (updated.changes !== 1) return null;
    const fresh = db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id) as any;
    const stage = requirementStageOf(fresh);
    if (!stage) return { id: task.id, stage: '' };
    const result = body.result && typeof body.result === 'object' ? body.result as Record<string, unknown> : {};
    const agent = fresh.assignee_agent_id ? db.prepare('SELECT id,name FROM agents WHERE id=?').get(fresh.assignee_agent_id) as { id: string; name: string } | undefined : undefined;
    recordEvent({
      taskId: task.id, type: 'run', stage, agent: agent ? { id: agent.id, name: agent.name } : null,
      status: result.incomplete === true ? 'incomplete' : body.status,
      summary: String(result.summary || result.error || '')
    });
    return { id: task.id, stage };
  })();
  if (!finished) return res.status(409).json({ error: 'Task is not running' });
  // 执行成功、这个阶段是“完成后自动流转”时，进入下一阶段并按规则派给负责人；已经是最后一个阶段时就走完了。
  // 单独一个事务：它出了问题时执行结果已经记下，需求停在当前阶段，可以在页面上手动流转
  const next = nextStageOf(finished.stage);
  if (body.status === 'completed' && ruleFor(finished.stage)?.kind === 'execute') {
    try {
      db.transaction(() => (next ? enterStage(finished.id, next, { source: 'auto' }) : completeRequirement(finished.id, finished.stage, 'auto', '最后一个阶段执行成功，自动完成')))();
    } catch (error) {
      console.error('需求自动流转失败：', finished.id, error);
    }
  }
  res.json({ ...taskResponse(db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id)), events: taskEvents(task.id) });
});

// ---------- 需求的流转 ----------
// 每个阶段怎么处理、对应哪个角色、要智能体做什么。规则对全部团队生效，页面上可以改
organizationRouter.get('/flow/rules', (_req, res) => {
  res.json({ stages: flowRules(), defaults: defaultFlowRules(), kinds: STAGE_KIND_LABELS });
});
organizationRouter.put('/flow/rules', (req, res) => {
  const saved = saveFlowRules((req.body as { stages?: unknown } | undefined)?.stages);
  if ('error' in saved) return res.status(400).json({ error: saved.error });
  res.json({ stages: saved.rules });
});
// 页面预选用：某个团队的需求进入某个阶段时会交给谁
organizationRouter.get('/flow/owner', (req, res) => {
  const stage = String(req.query.stage || '');
  if (!isRequirementStage(stage)) return res.status(400).json({ error: '未知的阶段' });
  // 不执行的阶段没有人接手
  const rule = ruleFor(stage);
  const owner = rule?.kind === 'execute' || rule?.kind === 'confirm' ? stageOwner(String(req.query.teamId || ''), rule.roleId) : { agent: null, reason: '' };
  const ownerAgent = owner.agent ? agentResponse(owner.agent) : null;
  res.json({
    agent: ownerAgent ? { id: ownerAgent.id, name: ownerAgent.name, roleName: ownerAgent.role_name, status: ownerAgent.status } : null,
    reason: owner.reason
  });
});

const flowActionSchema = z.object({
  action: z.enum(['advance', 'move']),
  stage: z.string().optional(),
  assigneeAgentId: z.string().optional()
});

// 人在页面上推进需求：advance 是卡片上的“开始”“通过”“下一阶段”，move 是拖到某一列或在需求里改阶段
organizationRouter.post('/tasks/:id/flow', (req, res) => {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id) as any;
  if (!task) return res.status(404).json({ error: 'Task not found' });
  // 没有阶段的普通任务在页面上显示在“需求登记”一列：流转时也按这个阶段处理，和以前一样可以把它推进成一条需求
  const current = requirementStageOf(task) || '需求登记';
  const body = parse(flowActionSchema, req.body, res); if (!body) return;
  if (task.status === 'running') return res.status(409).json({ error: '这个阶段还在执行中，要流转请先挂起' });
  if (body.assigneeAgentId && !db.prepare('SELECT 1 FROM agents WHERE id=?').get(body.assigneeAgentId)) return res.status(404).json({ error: 'Assignee agent not found' });
  let target = nextStageOf(current);
  if (body.action === 'move') {
    target = body.stage || '';
    if (!isRequirementStage(target)) return res.status(400).json({ error: '未知的阶段' });
    const payload = parseJson(task.payload, {}) as { forceTransfer?: unknown };
    if (!payload.forceTransfer && REQUIREMENT_STAGES.indexOf(target) - REQUIREMENT_STAGES.indexOf(current) > 1) {
      return res.status(400).json({ error: '只能按顺序流转到下一阶段；如需跨阶段流转，请先在需求中开启“强制流转”。' });
    }
    // 拖回原来那一列：什么也不用做
    if (target === current) return res.json({ ...taskResponse(task), events: taskEvents(task.id), flowWaiting: '' });
  }
  if (!target) {
    // 已经是最后一个阶段：确认发布，这条需求走完了。记下标记，页面上显示“已完成”、不再显示按钮
    db.transaction(() => completeRequirement(task.id, current, 'user', '确认发布'))();
    return res.json({ ...taskResponse(db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id)), events: taskEvents(task.id), flowWaiting: '' });
  }
  const waiting = db.transaction(() => enterStage(task.id, target, { source: 'user', assigneeAgentId: body.assigneeAgentId }))();
  res.json({ ...taskResponse(db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id)), events: taskEvents(task.id), flowWaiting: waiting });
});

organizationRouter.post('/workflows', (req, res) => {
  const body = parse(workflowSchema, req.body, res); if (!body) return;
  const referenceError = stepReferenceError(body.definition);
  if (referenceError) return res.status(404).json({ error: referenceError });
  const timestamp = now();
  const value = { id: id('workflow'), name: body.name, description: body.description, definition: JSON.stringify(body.definition), status: body.status, created_at: timestamp, updated_at: timestamp };
  db.prepare('INSERT INTO workflows (id,name,description,definition,status,created_at,updated_at) VALUES (@id,@name,@description,@definition,@status,@created_at,@updated_at)').run(value);
  res.status(201).json({ ...value, definition: body.definition });
});
organizationRouter.get('/workflows', (_req, res) => {
  res.json(getMany<any>('workflows').map(w => ({ ...w, definition: JSON.parse(w.definition) })));
});
organizationRouter.post('/workflows/:id/run', (req, res) => {
  const workflow = db.prepare('SELECT * FROM workflows WHERE id=?').get(req.params.id) as any;
  if (!workflow) return res.status(404).json({ error: 'Workflow not found' });
  const definition = JSON.parse(workflow.definition) as Array<{ id?: string; type: string; agentId?: string; roleId?: string; resourceIds: string[] }>;
  const referenceError = stepReferenceError(definition);
  if (referenceError) return res.status(404).json({ error: referenceError });
  const insertTask = db.prepare('INSERT INTO tasks (id,title,description,status,priority,assignee_agent_id,role_id,payload,result,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const createdTasks: string[] = [];
  db.transaction(() => {
    for (const [index, step] of definition.entries()) {
      const taskId = id('task'); const timestamp = now();
      insertTask.run(
        taskId, `${workflow.name} · Step ${index + 1}`, step.type, 'pending', 'normal', step.agentId ?? null, step.roleId ?? null,
        JSON.stringify({ workflowId: workflow.id, stepId: step.id ?? `step_${index + 1}`, resourceIds: step.resourceIds ?? [] }), null, timestamp, timestamp
      );
      createdTasks.push(taskId);
    }
  })();
  res.status(201).json({ workflowId: workflow.id, runId: id('run'), tasks: createdTasks });
});
organizationRouter.delete('/workflows/:id', (req, res) => {
  const existing = db.prepare('SELECT id FROM workflows WHERE id=?').get(req.params.id) as { id: string } | undefined;
  if (!existing) return res.status(404).json({ error: 'Workflow not found' });
  db.prepare("DELETE FROM tasks WHERE payload LIKE ?").run(`%\"workflowId\":\"${req.params.id}\"%`);
  db.prepare('DELETE FROM workflows WHERE id=?').run(req.params.id);
  res.status(204).send();
});

organizationRouter.post('/teams', (req, res) => {
  const assetError = teamAssetError(req.body);
  if (assetError) return res.status(400).json({ error: assetError });
  const body = parse(teamSchema, req.body, res); if (!body) return;
  for (const agentId of body.agentIds) {
    if (!db.prepare('SELECT 1 FROM agents WHERE id=?').get(agentId)) return res.status(404).json({ error: `Agent not found: ${agentId}` });
  }
  for (const workflowId of body.workflowIds) {
    if (!db.prepare('SELECT 1 FROM workflows WHERE id=?').get(workflowId)) return res.status(404).json({ error: `Workflow not found: ${workflowId}` });
  }
  const timestamp = now();
  const team = { id: id('team'), name: body.name, description: body.description, status: body.status, assets: JSON.stringify(body.assets), created_at: timestamp, updated_at: timestamp };
  try {
    db.prepare('INSERT INTO teams (id,name,description,status,assets,created_at,updated_at) VALUES (@id,@name,@description,@status,@assets,@created_at,@updated_at)').run(team);
  } catch (error) {
    if (String(error).includes('UNIQUE')) return res.status(409).json({ error: 'Team name already exists' });
    throw error;
  }
  const insertMember = db.prepare('INSERT INTO team_members (team_id,agent_id,joined_at) VALUES (?,?,?)');
  for (const agentId of body.agentIds) insertMember.run(team.id, agentId, timestamp);
  const insertWorkflow = db.prepare('INSERT INTO team_workflows (team_id,workflow_id,bound_at) VALUES (?,?,?)');
  for (const workflowId of body.workflowIds) insertWorkflow.run(team.id, workflowId, timestamp);
  res.status(201).json(teamResponse(db.prepare('SELECT * FROM teams WHERE id=?').get(team.id)));
});

function teamBindings(teamId: string) {
  const members = db.prepare('SELECT a.* FROM team_members tm JOIN agents a ON a.id=tm.agent_id WHERE tm.team_id=?').all(teamId) as any[];
  const workflows = db.prepare('SELECT w.* FROM team_workflows tw JOIN workflows w ON w.id=tw.workflow_id WHERE tw.team_id=? ORDER BY w.created_at DESC').all(teamId) as any[];
  const roleNames = allRoleNames();
  return {
    members: members.map(member => agentResponse(member, false, roleNames)),
    agentIds: members.map(member => member.id),
    workflows: workflows.map(workflow => ({ ...workflow, definition: JSON.parse(workflow.definition) })),
    workflowIds: workflows.map(workflow => workflow.id)
  };
}

// teams.assets 里存的是 JSON 文本
function teamAssets(stored: unknown) {
  const parsed = parseJson(typeof stored === 'string' ? stored : null, []);
  return Array.isArray(parsed) ? parsed : [];
}

function teamResponse(row: any) {
  return { ...row, assets: teamAssets(row.assets), ...teamBindings(row.id) };
}

organizationRouter.get('/teams', (_req, res) => {
  const teams = db.prepare('SELECT * FROM teams ORDER BY created_at DESC').all() as any[];
  res.json(teams.map(teamResponse));
});
organizationRouter.get('/teams/:id', (req, res) => {
  const team = db.prepare('SELECT * FROM teams WHERE id=?').get(req.params.id) as any;
  if (!team) return res.status(404).json({ error: 'Team not found' });
  res.json(teamResponse(team));
});
organizationRouter.patch('/teams/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM teams WHERE id=?').get(req.params.id) as any;
  if (!existing) return res.status(404).json({ error: 'Team not found' });
  const assetError = teamAssetError(req.body);
  if (assetError) return res.status(400).json({ error: assetError });
  const body = parsePatch(teamSchema.partial(), req.body, res); if (!body) return;
  if (body.agentIds) {
    for (const agentId of body.agentIds) {
      if (!db.prepare('SELECT 1 FROM agents WHERE id=?').get(agentId)) return res.status(404).json({ error: `Agent not found: ${agentId}` });
    }
  }
  if (body.workflowIds) {
    for (const workflowId of body.workflowIds) {
      if (!db.prepare('SELECT 1 FROM workflows WHERE id=?').get(workflowId)) return res.status(404).json({ error: `Workflow not found: ${workflowId}` });
    }
  }
  const timestamp = now();
  try {
    // 资产整组替换：请求里不带 assets 时保持原样，带空数组时清空
    db.prepare('UPDATE teams SET name=COALESCE(?,name),description=COALESCE(?,description),status=COALESCE(?,status),assets=COALESCE(?,assets),updated_at=? WHERE id=?').run(
      body.name ?? null, body.description ?? null, body.status ?? null, body.assets ? JSON.stringify(body.assets) : null, timestamp, req.params.id
    );
  } catch (error) {
    // 改成已有的团队名称
    if (String(error).includes('UNIQUE')) return res.status(409).json({ error: 'Team name already exists' });
    throw error;
  }
  if (body.agentIds) {
    db.prepare('DELETE FROM team_members WHERE team_id=?').run(req.params.id);
    const insertMember = db.prepare('INSERT INTO team_members (team_id,agent_id,joined_at) VALUES (?,?,?)');
    for (const agentId of body.agentIds) insertMember.run(req.params.id, agentId, timestamp);
  }
  if (body.workflowIds) {
    db.prepare('DELETE FROM team_workflows WHERE team_id=?').run(req.params.id);
    const insertWorkflow = db.prepare('INSERT INTO team_workflows (team_id,workflow_id,bound_at) VALUES (?,?,?)');
    for (const workflowId of body.workflowIds) insertWorkflow.run(req.params.id, workflowId, timestamp);
  }
  const updated = db.prepare('SELECT * FROM teams WHERE id=?').get(req.params.id) as any;
  res.json(teamResponse(updated));
});
organizationRouter.delete('/teams/:id', (req, res) => {
  const result = db.prepare('DELETE FROM teams WHERE id=?').run(req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Team not found' });
  res.status(204).send();
});

organizationRouter.delete('/tasks', (_req, res) => {
  const result = db.prepare('DELETE FROM tasks').run();
  res.json({ deleted: result.changes });
});

organizationRouter.delete('/tasks/:id', (req, res) => {
  const result = db.prepare('DELETE FROM tasks WHERE id=?').run(req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Task not found' });
  res.status(204).send();
});
