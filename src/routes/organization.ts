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
  roleId: z.string().optional(),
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
  assigneeAgentId: z.string().optional(),
  roleId: z.string().optional(),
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

function getMany<T>(table: string): T[] {
  return db.prepare(`SELECT * FROM ${table}`).all() as T[];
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
  const value = { id: id('agent'), name: body.name, description: body.description, status: body.status, role_id: body.roleId ?? null, metadata: JSON.stringify(body.metadata), health_url: body.healthUrl, is_active: body.isActive ? 1 : 0, last_health_check: null, health_message: '', probe_method: body.probeMethod, probe_headers: JSON.stringify(body.probeHeaders), probe_timeout_ms: body.probeTimeoutMs, expected_status: body.expectedStatus, skills: JSON.stringify(body.skills), mcp_servers: JSON.stringify(body.mcpServers), token_usage: JSON.stringify(body.tokenUsage), health_status_code: null, health_latency_ms: null, created_at: timestamp, updated_at: timestamp };
  db.prepare('INSERT INTO agents (id,name,description,status,role_id,metadata,health_url,is_active,last_health_check,health_message,probe_method,probe_headers,probe_timeout_ms,expected_status,skills,mcp_servers,token_usage,health_status_code,health_latency_ms,created_at,updated_at) VALUES (@id,@name,@description,@status,@role_id,@metadata,@health_url,@is_active,@last_health_check,@health_message,@probe_method,@probe_headers,@probe_timeout_ms,@expected_status,@skills,@mcp_servers,@token_usage,@health_status_code,@health_latency_ms,@created_at,@updated_at)').run(value);
  res.status(201).json({ ...value, roleId: value.role_id, metadata: body.metadata, healthUrl: body.healthUrl, isActive: Boolean(body.isActive), probeMethod: body.probeMethod, probeHeaders: body.probeHeaders, probeTimeoutMs: body.probeTimeoutMs, expectedStatus: body.expectedStatus });
});
organizationRouter.get('/agents', (req, res) => {
  const rows = db.prepare(`SELECT a.*, r.name AS role_name FROM agents a LEFT JOIN roles r ON r.id=a.role_id WHERE (?='' OR a.role_id=?)`).all(String(req.query.roleId ?? ''), String(req.query.roleId ?? '')) as any[];
  res.json(rows.map(a => ({ ...a, roleId: a.role_id, metadata: JSON.parse(a.metadata), healthUrl: a.health_url, isActive: Boolean(a.is_active), probeMethod: a.probe_method, probeHeaders: {}, probeTimeoutMs: a.probe_timeout_ms, expectedStatus: a.expected_status, skills: JSON.parse(a.skills || '[]'), mcpServers: JSON.parse(a.mcp_servers || '[]'), tokenUsage: JSON.parse(a.token_usage || '{"input":0,"output":0,"total":0}') })));
});
organizationRouter.get('/agents/:id', (req, res) => {
  const agent = db.prepare(`SELECT a.*, r.name AS role_name FROM agents a LEFT JOIN roles r ON r.id=a.role_id WHERE a.id=?`).get(req.params.id) as any;
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const currentTask = db.prepare(`SELECT * FROM tasks WHERE assignee_agent_id=? AND status IN ('assigned','running') ORDER BY CASE WHEN status='running' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`).get(agent.id) as any;
  res.json({ ...agent, roleId: agent.role_id, metadata: JSON.parse(agent.metadata), healthUrl: agent.health_url, isActive: Boolean(agent.is_active), probeMethod: agent.probe_method, probeHeaders: JSON.parse(agent.probe_headers || '{}'), probeTimeoutMs: agent.probe_timeout_ms, expectedStatus: agent.expected_status, skills: JSON.parse(agent.skills || '[]'), mcpServers: JSON.parse(agent.mcp_servers || '[]'), tokenUsage: JSON.parse(agent.token_usage || '{"input":0,"output":0,"total":0}'), currentTask: currentTask ? { ...currentTask, payload: JSON.parse(currentTask.payload || '{}') } : null });
});
organizationRouter.patch('/agents/:id', (req, res) => {
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(req.params.id) as any;
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  const body = agentSchema.partial().safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'Validation failed', details: body.error.flatten() });
  const patch = body.data;
  if (patch.roleId && !db.prepare('SELECT 1 FROM roles WHERE id=?').get(patch.roleId)) return res.status(404).json({ error: 'Role not found' });
  db.prepare(`UPDATE agents SET name=COALESCE(?,name),description=COALESCE(?,description),status=COALESCE(?,status),role_id=COALESCE(?,role_id),metadata=COALESCE(?,metadata),health_url=COALESCE(?,health_url),is_active=COALESCE(?,is_active),probe_method=COALESCE(?,probe_method),probe_headers=COALESCE(?,probe_headers),probe_timeout_ms=COALESCE(?,probe_timeout_ms),expected_status=COALESCE(?,expected_status),skills=COALESCE(?,skills),mcp_servers=COALESCE(?,mcp_servers),token_usage=COALESCE(?,token_usage),updated_at=? WHERE id=?`).run(
    patch.name ?? null, patch.description ?? null, patch.status ?? null, patch.roleId ?? null,
    patch.metadata ? JSON.stringify(patch.metadata) : null, patch.healthUrl ?? null,
    patch.isActive === undefined ? null : (patch.isActive ? 1 : 0), patch.probeMethod ?? null,
    patch.probeHeaders ? JSON.stringify(patch.probeHeaders) : null, patch.probeTimeoutMs ?? null,
    patch.expectedStatus ?? null, patch.skills ? JSON.stringify(patch.skills) : null,
    patch.mcpServers ? JSON.stringify(patch.mcpServers) : null,
    patch.tokenUsage ? JSON.stringify(patch.tokenUsage) : null, now(), req.params.id
  );
  const updated = db.prepare('SELECT * FROM agents WHERE id=?').get(req.params.id) as any;
  res.json({ ...updated, roleId: updated.role_id, metadata: JSON.parse(updated.metadata), healthUrl: updated.health_url, isActive: Boolean(updated.is_active) });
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
  const rows = db.prepare(`SELECT * FROM resources WHERE (?='' OR scope=? OR owner_agent_id=?)`).all(String(req.query.scope ?? ''), String(req.query.scope ?? ''), String(req.query.ownerAgentId ?? '')) as any[];
  res.json(rows.map(r => ({ ...r, ownerAgentId: r.owner_agent_id, content: JSON.parse(r.content) })));
});
organizationRouter.delete('/resources/:id', (req, res) => { db.prepare('DELETE FROM resources WHERE id=?').run(req.params.id); res.status(204).send(); });

organizationRouter.post('/tasks', (req, res) => {
  const body = parse(taskSchema, req.body, res); if (!body) return;
  if (body.assigneeAgentId && !db.prepare('SELECT 1 FROM agents WHERE id=?').get(body.assigneeAgentId)) return res.status(404).json({ error: 'Assignee agent not found' });
  if (body.roleId && !db.prepare('SELECT 1 FROM roles WHERE id=?').get(body.roleId)) return res.status(404).json({ error: 'Role not found' });
  const timestamp = now();
  const value = { id: id('task'), title: body.title, description: body.description, status: body.status, priority: body.priority, assignee_agent_id: body.assigneeAgentId ?? null, role_id: body.roleId ?? null, payload: JSON.stringify(body.payload), result: null, created_at: timestamp, updated_at: timestamp };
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
  res.json(rows.map(t => ({ ...t, assigneeAgentId: t.assignee_agent_id, roleId: t.role_id, payload: JSON.parse(t.payload) })));
});
organizationRouter.patch('/tasks/:id', (req, res) => {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id) as any;
  if (!task) return res.status(404).json({ error: 'Task not found' });
  const schema = taskSchema.partial().extend({ result: z.unknown().optional() });
  const body = schema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'Validation failed', details: body.error.flatten() });
  const patch = body.data;
  db.prepare(`UPDATE tasks SET title=COALESCE(?,title),description=COALESCE(?,description),status=COALESCE(?,status),priority=COALESCE(?,priority),assignee_agent_id=COALESCE(?,assignee_agent_id),role_id=COALESCE(?,role_id),payload=COALESCE(?,payload),result=COALESCE(?,result),updated_at=? WHERE id=?`).run(
    patch.title ?? null, patch.description ?? null, patch.status ?? null, patch.priority ?? null,
    patch.assigneeAgentId ?? null, patch.roleId ?? null,
    patch.payload ? JSON.stringify(patch.payload) : null,
    patch.result === undefined ? null : JSON.stringify(patch.result), now(), req.params.id
  );
  res.json(db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id));
});

organizationRouter.post('/workflows', (req, res) => {
  const body = parse(workflowSchema, req.body, res); if (!body) return;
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
  const createdTasks: any[] = [];
  for (const [index, step] of definition.entries()) {
    const taskId = id('task'); const timestamp = now();
    const agentId = step.agentId ?? null; const roleId = step.roleId ?? null;
    db.prepare('INSERT INTO tasks (id,title,description,status,priority,assignee_agent_id,role_id,payload,result,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      taskId, `${workflow.name} · Step ${index + 1}`, step.type, 'pending', 'normal', agentId, roleId,
      JSON.stringify({ workflowId: workflow.id, stepId: step.id ?? `step_${index + 1}`, resourceIds: step.resourceIds }), null, timestamp, timestamp
    );
    createdTasks.push(taskId);
  }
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
    members: members.map(member => ({ ...member, roleId: member.role_id, isActive: Boolean(member.is_active) })),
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
  const body = parse(teamSchema.partial(), req.body, res); if (!body) return;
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
