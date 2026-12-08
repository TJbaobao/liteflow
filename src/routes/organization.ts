import { Router, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { db } from '../database.js';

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
  metadata: z.record(z.string(), z.unknown()).default({}),
  healthUrl: z.string().url().or(z.literal('')).default(''),
  isActive: z.boolean().default(false),
  probeMethod: z.enum(['GET', 'POST', 'HEAD']).default('GET'),
  probeHeaders: z.record(z.string(), z.string()).default({}),
  probeTimeoutMs: z.number().int().min(100).max(30000).default(5000),
  expectedStatus: z.number().int().min(100).max(599).default(200),
  skills: z.array(z.object({ name: z.string(), description: z.string().default(''), status: z.enum(['available', 'disabled']).default('available') })).default([]),
  mcpServers: z.array(z.object({ name: z.string(), endpoint: z.string().default(''), status: z.enum(['connected', 'disconnected', 'unknown']).default('unknown') })).default([]),
  tokenUsage: z.object({ input: z.number().int().min(0).default(0), output: z.number().int().min(0).default(0), total: z.number().int().min(0).default(0) }).default({ input: 0, output: 0, total: 0 })
});

const resourceSchema = z.object({
  name: z.string().min(1),
  type: z.string().min(1),
  scope: z.enum(['organization', 'role', 'agent']).default('organization'),
  ownerAgentId: z.string().optional(),
  content: z.record(z.string(), z.unknown()).default({})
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

const teamSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  status: z.enum(['active', 'paused', 'archived']).default('active'),
  agentIds: z.array(z.string()).default([]),
  workflowIds: z.array(z.string()).default([])
});

const heartbeatSchema = z.object({
  status: z.enum(['online', 'busy']).default('online'),
  metadata: z.record(z.string(), z.unknown()).optional()
});

// 客户端主动上报本机智能体：只接收名称、版本、运行状态，以及技能和 MCP 服务的名称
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
    skills: z.array(z.string().min(1).max(200)).max(500).default([]),
    mcpServers: z.array(z.string().min(1).max(200)).max(500).default([])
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

const insertAgent = db.prepare('INSERT INTO agents (id,name,description,status,role_id,metadata,health_url,is_active,last_health_check,health_message,probe_method,probe_headers,probe_timeout_ms,expected_status,skills,mcp_servers,token_usage,health_status_code,health_latency_ms,created_at,updated_at) VALUES (@id,@name,@description,@status,@role_id,@metadata,@health_url,@is_active,@last_health_check,@health_message,@probe_method,@probe_headers,@probe_timeout_ms,@expected_status,@skills,@mcp_servers,@token_usage,@health_status_code,@health_latency_ms,@created_at,@updated_at)');

function agentResponse(agent: any, includeProbeHeaders = false) {
  const { probe_headers, ...rest } = agent;
  const heartbeatStale = Boolean(agent.last_heartbeat_at && Date.now() - Date.parse(agent.last_heartbeat_at) > HEARTBEAT_STALE_MS);
  return {
    ...rest,
    roleId: agent.role_id,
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
  if (body.roleId && !db.prepare('SELECT 1 FROM roles WHERE id=?').get(body.roleId)) return res.status(404).json({ error: 'Role not found' });
  const timestamp = now();
  const value = { id: id('agent'), name: body.name, description: body.description, status: body.status, role_id: body.roleId || null, metadata: JSON.stringify(body.metadata), health_url: body.healthUrl, is_active: body.isActive ? 1 : 0, last_health_check: null, health_message: '', last_heartbeat_at: null, probe_method: body.probeMethod, probe_headers: JSON.stringify(body.probeHeaders), probe_timeout_ms: body.probeTimeoutMs, expected_status: body.expectedStatus, skills: JSON.stringify(body.skills), mcp_servers: JSON.stringify(body.mcpServers), token_usage: JSON.stringify(body.tokenUsage), health_status_code: null, health_latency_ms: null, created_at: timestamp, updated_at: timestamp };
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
      const skills = JSON.stringify(agent.skills.map(name => ({ name, description: '', status: 'available' })));
      const mcpServers = JSON.stringify(agent.mcpServers.map(name => ({ name, endpoint: '', status: 'unknown' })));
      const metadata = JSON.stringify({ source: 'report', agentName: agent.name, version: agent.version, path: agent.path, hostname: body.node.hostname, platform: body.node.platform, canExecute: agent.executable });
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
      insertAgent.run({ id: agentId, name: `${agent.name}@${body.node.hostname}`, description: reportDescription(agent.name, agent.version, body.node.platform), status: 'offline', role_id: null, metadata, health_url: '', is_active: 0, last_health_check: null, health_message: '', probe_method: 'GET', probe_headers: '{}', probe_timeout_ms: 5000, expected_status: 200, skills, mcp_servers: mcpServers, token_usage: '{"input":0,"output":0,"total":0}', health_status_code: null, health_latency_ms: null, created_at: timestamp, updated_at: timestamp });
      db.prepare('UPDATE agents SET status=?,is_active=?,report_key=?,last_heartbeat_at=? WHERE id=?').run(agent.running ? 'online' : 'offline', agent.running ? 1 : 0, prefix + agent.key, timestamp, agentId);
    }
    // 这台主机本次没有再上报的智能体：保留记录，置为离线且不活跃
    for (const row of db.prepare('SELECT id,report_key FROM agents WHERE report_key IS NOT NULL').all() as Array<{ id: string; report_key: string }>) {
      if (!row.report_key.startsWith(prefix) || reportedKeys.has(row.report_key)) continue;
      db.prepare("UPDATE agents SET status=CASE WHEN status='disabled' THEN status ELSE 'offline' END,is_active=0,last_heartbeat_at=NULL,updated_at=? WHERE id=?").run(timestamp, row.id);
      missing += 1;
    }
  })();
  res.json({ node: body.node.hostname, reported: body.agents.length, offline: missing });
});
organizationRouter.get('/agents', (req, res) => {
  const rows = db.prepare(`SELECT a.*, r.name AS role_name FROM agents a LEFT JOIN roles r ON r.id=a.role_id WHERE (?='' OR a.role_id=?)`).all(String(req.query.roleId ?? ''), String(req.query.roleId ?? '')) as any[];
  res.json(rows.map(a => ({ ...agentResponse(a), currentTaskId: currentTaskFor(a.id)?.id ?? null })));
});
organizationRouter.get('/agents/:id', (req, res) => {
  const agent = db.prepare(`SELECT a.*, r.name AS role_name FROM agents a LEFT JOIN roles r ON r.id=a.role_id WHERE a.id=?`).get(req.params.id) as any;
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const currentTask = currentTaskFor(agent.id);
  res.json({ ...agentResponse(agent, true), currentTask: currentTask ? { ...currentTask, payload: JSON.parse(currentTask.payload || '{}') } : null });
});
organizationRouter.patch('/agents/:id', (req, res) => {
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(req.params.id) as any;
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const patch = parsePatch(agentSchema.partial(), req.body, res); if (!patch) return;
  if (patch.roleId && !db.prepare('SELECT 1 FROM roles WHERE id=?').get(patch.roleId)) return res.status(404).json({ error: 'Role not found' });
  const next = {
    name: patch.name ?? agent.name,
    description: patch.description ?? agent.description,
    status: patch.status ?? agent.status,
    role_id: patch.roleId === undefined ? agent.role_id : patch.roleId || null,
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
  db.prepare('UPDATE agents SET name=@name,description=@description,status=@status,role_id=@role_id,metadata=@metadata,health_url=@health_url,is_active=@is_active,probe_method=@probe_method,probe_headers=@probe_headers,probe_timeout_ms=@probe_timeout_ms,expected_status=@expected_status,skills=@skills,mcp_servers=@mcp_servers,token_usage=@token_usage,updated_at=@updated_at WHERE id=@id').run(next);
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

organizationRouter.post('/resources', (req, res) => {
  const body = parse(resourceSchema, req.body, res); if (!body) return;
  if (body.ownerAgentId && !db.prepare('SELECT 1 FROM agents WHERE id=?').get(body.ownerAgentId)) return res.status(404).json({ error: 'Owner agent not found' });
  const timestamp = now();
  const value = { id: id('resource'), name: body.name, type: body.type, scope: body.scope, owner_agent_id: body.ownerAgentId ?? null, content: JSON.stringify(body.content), created_at: timestamp, updated_at: timestamp };
  db.prepare('INSERT INTO resources (id,name,type,scope,owner_agent_id,content,created_at,updated_at) VALUES (@id,@name,@type,@scope,@owner_agent_id,@content,@created_at,@updated_at)').run(value);
  res.status(201).json({ ...value, ownerAgentId: value.owner_agent_id, content: body.content });
});
organizationRouter.get('/resources', (req, res) => {
  const clauses: string[] = []; const params: string[] = [];
  if (req.query.scope) { clauses.push('scope=?'); params.push(String(req.query.scope)); }
  if (req.query.ownerAgentId) { clauses.push('owner_agent_id=?'); params.push(String(req.query.ownerAgentId)); }
  const rows = db.prepare(`SELECT * FROM resources${clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''}`).all(...params) as any[];
  res.json(rows.map(r => ({ ...r, ownerAgentId: r.owner_agent_id, content: JSON.parse(r.content) })));
});
organizationRouter.delete('/resources/:id', (req, res) => { db.prepare('DELETE FROM resources WHERE id=?').run(req.params.id); res.status(204).send(); });

organizationRouter.post('/tasks', (req, res) => {
  const body = parse(taskSchema, req.body, res); if (!body) return;
  if (body.assigneeAgentId && !db.prepare('SELECT 1 FROM agents WHERE id=?').get(body.assigneeAgentId)) return res.status(404).json({ error: 'Assignee agent not found' });
  if (body.roleId && !db.prepare('SELECT 1 FROM roles WHERE id=?').get(body.roleId)) return res.status(404).json({ error: 'Role not found' });
  const timestamp = now();
  const value = { id: id('task'), title: body.title, description: body.description, status: body.status, priority: body.priority, assignee_agent_id: body.assigneeAgentId || null, role_id: body.roleId || null, payload: JSON.stringify(body.payload), result: null, created_at: timestamp, updated_at: timestamp };
  db.prepare('INSERT INTO tasks (id,title,description,status,priority,assignee_agent_id,role_id,payload,result,created_at,updated_at) VALUES (@id,@title,@description,@status,@priority,@assignee_agent_id,@role_id,@payload,@result,@created_at,@updated_at)').run(value);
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
  res.json(taskResponse(task));
});
organizationRouter.patch('/tasks/:id', (req, res) => {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id) as any;
  if (!task) return res.status(404).json({ error: 'Task not found' });
  const patch = parsePatch(taskSchema.partial().extend({ result: z.unknown().optional() }), req.body, res); if (!patch) return;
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
  res.json({ task: taskResponse(outcome.task), agentKey: outcome.agentKey });
});

// 完成上报：只在任务仍是执行中时生效，避免覆盖页面上的挂起和改派
organizationRouter.post('/tasks/:id/finish', (req, res) => {
  const task = db.prepare('SELECT id,status,result FROM tasks WHERE id=?').get(req.params.id) as { id: string; status: string; result: string | null } | undefined;
  if (!task) return res.status(404).json({ error: 'Task not found' });
  const body = parse(finishSchema, req.body, res); if (!body) return;
  const updated = db.prepare("UPDATE tasks SET status=?,result=?,updated_at=? WHERE id=? AND status='running'").run(body.status, body.result === undefined ? task.result : JSON.stringify(body.result), now(), task.id);
  if (updated.changes !== 1) return res.status(409).json({ error: 'Task is not running' });
  res.json(taskResponse(db.prepare('SELECT * FROM tasks WHERE id=?').get(task.id)));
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
  const body = parse(teamSchema, req.body, res); if (!body) return;
  for (const agentId of body.agentIds) {
    if (!db.prepare('SELECT 1 FROM agents WHERE id=?').get(agentId)) return res.status(404).json({ error: `Agent not found: ${agentId}` });
  }
  for (const workflowId of body.workflowIds) {
    if (!db.prepare('SELECT 1 FROM workflows WHERE id=?').get(workflowId)) return res.status(404).json({ error: `Workflow not found: ${workflowId}` });
  }
  const timestamp = now();
  const team = { id: id('team'), name: body.name, description: body.description, status: body.status, created_at: timestamp, updated_at: timestamp };
  try {
    db.prepare('INSERT INTO teams (id,name,description,status,created_at,updated_at) VALUES (@id,@name,@description,@status,@created_at,@updated_at)').run(team);
  } catch (error) {
    if (String(error).includes('UNIQUE')) return res.status(409).json({ error: 'Team name already exists' });
    throw error;
  }
  const insertMember = db.prepare('INSERT INTO team_members (team_id,agent_id,joined_at) VALUES (?,?,?)');
  for (const agentId of body.agentIds) insertMember.run(team.id, agentId, timestamp);
  const insertWorkflow = db.prepare('INSERT INTO team_workflows (team_id,workflow_id,bound_at) VALUES (?,?,?)');
  for (const workflowId of body.workflowIds) insertWorkflow.run(team.id, workflowId, timestamp);
  res.status(201).json({ ...team, agentIds: body.agentIds, workflowIds: body.workflowIds });
});

function teamBindings(teamId: string) {
  const members = db.prepare(`SELECT a.*, r.name AS role_name FROM team_members tm JOIN agents a ON a.id=tm.agent_id LEFT JOIN roles r ON r.id=a.role_id WHERE tm.team_id=?`).all(teamId) as any[];
  const workflows = db.prepare(`SELECT w.* FROM team_workflows tw JOIN workflows w ON w.id=tw.workflow_id WHERE tw.team_id=? ORDER BY w.created_at DESC`).all(teamId) as any[];
  return {
    members: members.map(member => agentResponse(member)),
    agentIds: members.map(member => member.id),
    workflows: workflows.map(workflow => ({ ...workflow, definition: JSON.parse(workflow.definition) })),
    workflowIds: workflows.map(workflow => workflow.id)
  };
}

organizationRouter.get('/teams', (_req, res) => {
  const teams = db.prepare('SELECT * FROM teams ORDER BY created_at DESC').all() as any[];
  res.json(teams.map(team => ({ ...team, ...teamBindings(team.id) })));
});
organizationRouter.get('/teams/:id', (req, res) => {
  const team = db.prepare('SELECT * FROM teams WHERE id=?').get(req.params.id) as any;
  if (!team) return res.status(404).json({ error: 'Team not found' });
  res.json({ ...team, ...teamBindings(team.id) });
});
organizationRouter.patch('/teams/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM teams WHERE id=?').get(req.params.id) as any;
  if (!existing) return res.status(404).json({ error: 'Team not found' });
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
  db.prepare(`UPDATE teams SET name=COALESCE(?,name),description=COALESCE(?,description),status=COALESCE(?,status),updated_at=? WHERE id=?`).run(
    body.name ?? null, body.description ?? null, body.status ?? null, timestamp, req.params.id
  );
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
  res.json({ ...updated, ...teamBindings(req.params.id) });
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
