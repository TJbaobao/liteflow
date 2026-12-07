"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.FIXED_ROLE_NAMES = exports.organizationRouter = void 0;
const express_1 = require("express");
const node_crypto_1 = __importDefault(require("node:crypto"));
const zod_1 = require("zod");
const database_js_1 = require("../database.js");
exports.organizationRouter = (0, express_1.Router)();
exports.FIXED_ROLE_NAMES = ['产品', '开发', '测试', '运维', '数据库工程师'];
const roleSchema = zod_1.z.object({
    name: zod_1.z.enum(exports.FIXED_ROLE_NAMES),
    description: zod_1.z.string().default(''),
    permissions: zod_1.z.array(zod_1.z.string()).default([])
});
const agentSchema = zod_1.z.object({
    name: zod_1.z.string().min(1),
    description: zod_1.z.string().default(''),
    status: zod_1.z.enum(['online', 'busy', 'offline', 'disabled']).default('offline'),
    roleId: zod_1.z.string().optional(),
    metadata: zod_1.z.record(zod_1.z.string(), zod_1.z.unknown()).default({}),
    healthUrl: zod_1.z.string().url().or(zod_1.z.literal('')).default(''),
    isActive: zod_1.z.boolean().default(false),
    probeMethod: zod_1.z.enum(['GET', 'POST', 'HEAD']).default('GET'),
    probeHeaders: zod_1.z.record(zod_1.z.string(), zod_1.z.string()).default({}),
    probeTimeoutMs: zod_1.z.number().int().min(100).max(30000).default(5000),
    expectedStatus: zod_1.z.number().int().min(100).max(599).default(200),
    skills: zod_1.z.array(zod_1.z.object({ name: zod_1.z.string(), description: zod_1.z.string().default(''), status: zod_1.z.enum(['available', 'disabled']).default('available') })).default([]),
    mcpServers: zod_1.z.array(zod_1.z.object({ name: zod_1.z.string(), endpoint: zod_1.z.string().default(''), status: zod_1.z.enum(['connected', 'disconnected', 'unknown']).default('unknown') })).default([]),
    tokenUsage: zod_1.z.object({ input: zod_1.z.number().int().min(0).default(0), output: zod_1.z.number().int().min(0).default(0), total: zod_1.z.number().int().min(0).default(0) }).default({ input: 0, output: 0, total: 0 })
});
const resourceSchema = zod_1.z.object({
    name: zod_1.z.string().min(1),
    type: zod_1.z.string().min(1),
    scope: zod_1.z.enum(['organization', 'role', 'agent']).default('organization'),
    ownerAgentId: zod_1.z.string().optional(),
    content: zod_1.z.record(zod_1.z.string(), zod_1.z.unknown()).default({})
});
const taskSchema = zod_1.z.object({
    title: zod_1.z.string().min(1),
    description: zod_1.z.string().default(''),
    status: zod_1.z.enum(['pending', 'assigned', 'running', 'completed', 'failed', 'cancelled']).default('pending'),
    priority: zod_1.z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
    assigneeAgentId: zod_1.z.string().optional(),
    roleId: zod_1.z.string().optional(),
    payload: zod_1.z.record(zod_1.z.string(), zod_1.z.unknown()).default({})
});
const workflowSchema = zod_1.z.object({
    name: zod_1.z.string().min(1),
    description: zod_1.z.string().default(''),
    definition: zod_1.z.array(zod_1.z.object({
        id: zod_1.z.string().optional(),
        type: zod_1.z.string(),
        agentId: zod_1.z.string().optional(),
        roleId: zod_1.z.string().optional(),
        resourceIds: zod_1.z.array(zod_1.z.string()).default([]),
        next: zod_1.z.array(zod_1.z.string()).default([])
    })).default([]),
    status: zod_1.z.enum(['draft', 'active', 'paused', 'archived']).default('draft')
});
const teamSchema = zod_1.z.object({
    name: zod_1.z.string().min(1),
    description: zod_1.z.string().default(''),
    status: zod_1.z.enum(['active', 'paused', 'archived']).default('active'),
    agentIds: zod_1.z.array(zod_1.z.string()).default([])
});
function id(prefix) {
    return `${prefix}_${node_crypto_1.default.randomUUID()}`;
}
function parse(schema, body, res) {
    const result = schema.safeParse(body);
    if (!result.success) {
        res.status(400).json({ error: 'Validation failed', details: result.error.flatten() });
        return;
    }
    return result.data;
}
function now() { return new Date().toISOString(); }
function getMany(table) {
    return database_js_1.db.prepare(`SELECT * FROM ${table}`).all();
}
exports.organizationRouter.get('/health', (_req, res) => res.json({ status: 'ok', service: 'liteflow-agent-organizer' }));
exports.organizationRouter.get('/overview', (_req, res) => {
    res.json({
        agents: database_js_1.db.prepare('SELECT COUNT(*) AS count FROM agents').get(),
        roles: database_js_1.db.prepare('SELECT COUNT(*) AS count FROM roles').get(),
        tasks: database_js_1.db.prepare('SELECT COUNT(*) AS count FROM tasks').get(),
        resources: database_js_1.db.prepare('SELECT COUNT(*) AS count FROM resources').get(),
        workflows: database_js_1.db.prepare('SELECT COUNT(*) AS count FROM workflows').get()
    });
});
exports.organizationRouter.post('/roles', (req, res) => {
    const body = parse(roleSchema, req.body, res);
    if (!body)
        return;
    const existing = database_js_1.db.prepare('SELECT * FROM roles WHERE name=?').get(body.name);
    if (existing) {
        return res.json({ ...existing, permissions: JSON.parse(existing.permissions) });
    }
    const value = { id: id('role'), name: body.name, description: body.description, permissions: JSON.stringify(body.permissions), created_at: now() };
    database_js_1.db.prepare('INSERT INTO roles (id,name,description,permissions,created_at) VALUES (@id,@name,@description,@permissions,@created_at)').run(value);
    res.status(201).json({ ...value, permissions: body.permissions });
});
exports.organizationRouter.get('/roles', (_req, res) => res.json(getMany('roles').map(r => ({ ...r, permissions: JSON.parse(r.permissions) }))));
exports.organizationRouter.put('/roles/:id', (req, res) => {
    const body = parse(roleSchema, req.body, res);
    if (!body)
        return;
    const existing = database_js_1.db.prepare('SELECT id FROM roles WHERE id=?').get(req.params.id);
    if (!existing)
        return res.status(404).json({ error: 'Role not found' });
    if (!exports.FIXED_ROLE_NAMES.includes(body.name))
        return res.status(400).json({ error: 'Only fixed organization roles are allowed' });
    const result = database_js_1.db.prepare('UPDATE roles SET name=?,description=?,permissions=? WHERE id=?').run(body.name, body.description, JSON.stringify(body.permissions), req.params.id);
    if (!result.changes)
        return res.status(404).json({ error: 'Role not found' });
    res.json({ id: req.params.id, ...body });
});
exports.organizationRouter.delete('/roles/:id', (req, res) => {
    const existing = database_js_1.db.prepare('SELECT id FROM roles WHERE id=?').get(req.params.id);
    if (!existing)
        return res.status(404).json({ error: 'Role not found' });
    return res.status(409).json({ error: 'Fixed organization roles cannot be deleted' });
});
exports.organizationRouter.post('/agents', (req, res) => {
    const body = parse(agentSchema, req.body, res);
    if (!body)
        return;
    if (body.roleId && !database_js_1.db.prepare('SELECT 1 FROM roles WHERE id=?').get(body.roleId))
        return res.status(404).json({ error: 'Role not found' });
    const timestamp = now();
    const value = { id: id('agent'), name: body.name, description: body.description, status: body.status, role_id: body.roleId ?? null, metadata: JSON.stringify(body.metadata), health_url: body.healthUrl, is_active: body.isActive ? 1 : 0, last_health_check: null, health_message: '', probe_method: body.probeMethod, probe_headers: JSON.stringify(body.probeHeaders), probe_timeout_ms: body.probeTimeoutMs, expected_status: body.expectedStatus, skills: JSON.stringify(body.skills), mcp_servers: JSON.stringify(body.mcpServers), token_usage: JSON.stringify(body.tokenUsage), health_status_code: null, health_latency_ms: null, created_at: timestamp, updated_at: timestamp };
    database_js_1.db.prepare('INSERT INTO agents (id,name,description,status,role_id,metadata,health_url,is_active,last_health_check,health_message,probe_method,probe_headers,probe_timeout_ms,expected_status,skills,mcp_servers,token_usage,health_status_code,health_latency_ms,created_at,updated_at) VALUES (@id,@name,@description,@status,@role_id,@metadata,@health_url,@is_active,@last_health_check,@health_message,@probe_method,@probe_headers,@probe_timeout_ms,@expected_status,@skills,@mcp_servers,@token_usage,@health_status_code,@health_latency_ms,@created_at,@updated_at)').run(value);
    res.status(201).json({ ...value, roleId: value.role_id, metadata: body.metadata, healthUrl: body.healthUrl, isActive: Boolean(body.isActive), probeMethod: body.probeMethod, probeHeaders: body.probeHeaders, probeTimeoutMs: body.probeTimeoutMs, expectedStatus: body.expectedStatus });
});
exports.organizationRouter.get('/agents', (req, res) => {
    const rows = database_js_1.db.prepare(`SELECT a.*, r.name AS role_name FROM agents a LEFT JOIN roles r ON r.id=a.role_id WHERE (?='' OR a.role_id=?)`).all(String(req.query.roleId ?? ''), String(req.query.roleId ?? ''));
    res.json(rows.map(a => ({ ...a, roleId: a.role_id, metadata: JSON.parse(a.metadata), healthUrl: a.health_url, isActive: Boolean(a.is_active), probeMethod: a.probe_method, probeHeaders: {}, probeTimeoutMs: a.probe_timeout_ms, expectedStatus: a.expected_status, skills: JSON.parse(a.skills || '[]'), mcpServers: JSON.parse(a.mcp_servers || '[]'), tokenUsage: JSON.parse(a.token_usage || '{"input":0,"output":0,"total":0}') })));
});
exports.organizationRouter.get('/agents/:id', (req, res) => {
    const agent = database_js_1.db.prepare(`SELECT a.*, r.name AS role_name FROM agents a LEFT JOIN roles r ON r.id=a.role_id WHERE a.id=?`).get(req.params.id);
    if (!agent)
        return res.status(404).json({ error: 'Agent not found' });
    const currentTask = database_js_1.db.prepare(`SELECT * FROM tasks WHERE assignee_agent_id=? AND status IN ('assigned','running') ORDER BY CASE WHEN status='running' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`).get(agent.id);
    res.json({ ...agent, roleId: agent.role_id, metadata: JSON.parse(agent.metadata), healthUrl: agent.health_url, isActive: Boolean(agent.is_active), probeMethod: agent.probe_method, probeHeaders: JSON.parse(agent.probe_headers || '{}'), probeTimeoutMs: agent.probe_timeout_ms, expectedStatus: agent.expected_status, skills: JSON.parse(agent.skills || '[]'), mcpServers: JSON.parse(agent.mcp_servers || '[]'), tokenUsage: JSON.parse(agent.token_usage || '{"input":0,"output":0,"total":0}'), currentTask: currentTask ? { ...currentTask, payload: JSON.parse(currentTask.payload || '{}') } : null });
});
exports.organizationRouter.patch('/agents/:id', (req, res) => {
    const agent = database_js_1.db.prepare('SELECT * FROM agents WHERE id=?').get(req.params.id);
    if (!agent)
        return res.status(404).json({ error: 'Agent not found' });
    const body = agentSchema.partial().safeParse(req.body);
    if (!body.success)
        return res.status(400).json({ error: 'Validation failed', details: body.error.flatten() });
    const patch = body.data;
    if (patch.roleId && !database_js_1.db.prepare('SELECT 1 FROM roles WHERE id=?').get(patch.roleId))
        return res.status(404).json({ error: 'Role not found' });
    database_js_1.db.prepare(`UPDATE agents SET name=COALESCE(?,name),description=COALESCE(?,description),status=COALESCE(?,status),role_id=COALESCE(?,role_id),metadata=COALESCE(?,metadata),health_url=COALESCE(?,health_url),is_active=COALESCE(?,is_active),probe_method=COALESCE(?,probe_method),probe_headers=COALESCE(?,probe_headers),probe_timeout_ms=COALESCE(?,probe_timeout_ms),expected_status=COALESCE(?,expected_status),skills=COALESCE(?,skills),mcp_servers=COALESCE(?,mcp_servers),token_usage=COALESCE(?,token_usage),updated_at=? WHERE id=?`).run(patch.name ?? null, patch.description ?? null, patch.status ?? null, patch.roleId ?? null, patch.metadata ? JSON.stringify(patch.metadata) : null, patch.healthUrl ?? null, patch.isActive === undefined ? null : (patch.isActive ? 1 : 0), patch.probeMethod ?? null, patch.probeHeaders ? JSON.stringify(patch.probeHeaders) : null, patch.probeTimeoutMs ?? null, patch.expectedStatus ?? null, patch.skills ? JSON.stringify(patch.skills) : null, patch.mcpServers ? JSON.stringify(patch.mcpServers) : null, patch.tokenUsage ? JSON.stringify(patch.tokenUsage) : null, now(), req.params.id);
    const updated = database_js_1.db.prepare('SELECT * FROM agents WHERE id=?').get(req.params.id);
    res.json({ ...updated, roleId: updated.role_id, metadata: JSON.parse(updated.metadata), healthUrl: updated.health_url, isActive: Boolean(updated.is_active) });
});
exports.organizationRouter.post('/agents/:id/health', async (req, res) => {
    const agent = database_js_1.db.prepare('SELECT * FROM agents WHERE id=?').get(req.params.id);
    if (!agent)
        return res.status(404).json({ error: 'Agent not found' });
    if (!agent.health_url)
        return res.status(400).json({ error: 'Agent has no target URL' });
    const started = Date.now();
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), agent.probe_timeout_ms || 5000);
        let probeHeaders = {};
        try {
            probeHeaders = JSON.parse(agent.probe_headers || '{}');
        }
        catch {
            probeHeaders = {};
        }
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
        database_js_1.db.prepare('UPDATE agents SET is_active=?,last_health_check=?,health_message=?,health_status_code=?,health_latency_ms=?,updated_at=? WHERE id=?').run(healthy ? 1 : 0, checkedAt, message, response.status, latencyMs, checkedAt, agent.id);
        res.json({ agentId: agent.id, healthy, statusCode: response.status, expectedStatus, latencyMs, message, checkedAt });
    }
    catch (error) {
        const checkedAt = now();
        const latencyMs = Date.now() - started;
        const message = error instanceof Error ? error.message : 'Health probe failed';
        database_js_1.db.prepare('UPDATE agents SET is_active=0,last_health_check=?,health_message=?,health_status_code=?,health_latency_ms=?,updated_at=? WHERE id=?').run(checkedAt, message, null, latencyMs, checkedAt, agent.id);
        res.json({ agentId: agent.id, healthy: false, statusCode: null, expectedStatus: agent.expected_status || 200, latencyMs, message, checkedAt });
    }
});
exports.organizationRouter.delete('/agents/:id', (req, res) => { database_js_1.db.prepare('DELETE FROM agents WHERE id=?').run(req.params.id); res.status(204).send(); });
exports.organizationRouter.post('/resources', (req, res) => {
    const body = parse(resourceSchema, req.body, res);
    if (!body)
        return;
    if (body.ownerAgentId && !database_js_1.db.prepare('SELECT 1 FROM agents WHERE id=?').get(body.ownerAgentId))
        return res.status(404).json({ error: 'Owner agent not found' });
    const timestamp = now();
    const value = { id: id('resource'), name: body.name, type: body.type, scope: body.scope, owner_agent_id: body.ownerAgentId ?? null, content: JSON.stringify(body.content), created_at: timestamp, updated_at: timestamp };
    database_js_1.db.prepare('INSERT INTO resources (id,name,type,scope,owner_agent_id,content,created_at,updated_at) VALUES (@id,@name,@type,@scope,@owner_agent_id,@content,@created_at,@updated_at)').run(value);
    res.status(201).json({ ...value, ownerAgentId: value.owner_agent_id, content: body.content });
});
exports.organizationRouter.get('/resources', (req, res) => {
    const rows = database_js_1.db.prepare(`SELECT * FROM resources WHERE (?='' OR scope=? OR owner_agent_id=?)`).all(String(req.query.scope ?? ''), String(req.query.scope ?? ''), String(req.query.ownerAgentId ?? ''));
    res.json(rows.map(r => ({ ...r, ownerAgentId: r.owner_agent_id, content: JSON.parse(r.content) })));
});
exports.organizationRouter.delete('/resources/:id', (req, res) => { database_js_1.db.prepare('DELETE FROM resources WHERE id=?').run(req.params.id); res.status(204).send(); });
exports.organizationRouter.post('/tasks', (req, res) => {
    const body = parse(taskSchema, req.body, res);
    if (!body)
        return;
    if (body.assigneeAgentId && !database_js_1.db.prepare('SELECT 1 FROM agents WHERE id=?').get(body.assigneeAgentId))
        return res.status(404).json({ error: 'Assignee agent not found' });
    if (body.roleId && !database_js_1.db.prepare('SELECT 1 FROM roles WHERE id=?').get(body.roleId))
        return res.status(404).json({ error: 'Role not found' });
    const timestamp = now();
    const value = { id: id('task'), title: body.title, description: body.description, status: body.status, priority: body.priority, assignee_agent_id: body.assigneeAgentId ?? null, role_id: body.roleId ?? null, payload: JSON.stringify(body.payload), result: null, created_at: timestamp, updated_at: timestamp };
    database_js_1.db.prepare('INSERT INTO tasks (id,title,description,status,priority,assignee_agent_id,role_id,payload,result,created_at,updated_at) VALUES (@id,@title,@description,@status,@priority,@assignee_agent_id,@role_id,@payload,@result,@created_at,@updated_at)').run(value);
    res.status(201).json({ ...value, assigneeAgentId: value.assignee_agent_id, roleId: value.role_id, payload: body.payload });
});
exports.organizationRouter.get('/tasks', (req, res) => {
    let sql = 'SELECT t.*, a.name AS assignee_name, r.name AS role_name FROM tasks t LEFT JOIN agents a ON a.id=t.assignee_agent_id LEFT JOIN roles r ON r.id=t.role_id';
    const clauses = [];
    const params = [];
    if (req.query.status) {
        clauses.push('t.status=?');
        params.push(req.query.status);
    }
    if (req.query.assigneeAgentId) {
        clauses.push('t.assignee_agent_id=?');
        params.push(req.query.assigneeAgentId);
    }
    if (req.query.roleId) {
        clauses.push('t.role_id=?');
        params.push(req.query.roleId);
    }
    if (clauses.length)
        sql += ' WHERE ' + clauses.join(' AND ');
    sql += ' ORDER BY t.created_at DESC';
    const rows = database_js_1.db.prepare(sql).all(...params);
    res.json(rows.map(t => ({ ...t, assigneeAgentId: t.assignee_agent_id, roleId: t.role_id, payload: JSON.parse(t.payload) })));
});
exports.organizationRouter.patch('/tasks/:id', (req, res) => {
    const task = database_js_1.db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id);
    if (!task)
        return res.status(404).json({ error: 'Task not found' });
    const schema = taskSchema.partial().extend({ result: zod_1.z.unknown().optional() });
    const body = schema.safeParse(req.body);
    if (!body.success)
        return res.status(400).json({ error: 'Validation failed', details: body.error.flatten() });
    const patch = body.data;
    database_js_1.db.prepare(`UPDATE tasks SET title=COALESCE(?,title),description=COALESCE(?,description),status=COALESCE(?,status),priority=COALESCE(?,priority),assignee_agent_id=COALESCE(?,assignee_agent_id),role_id=COALESCE(?,role_id),payload=COALESCE(?,payload),result=COALESCE(?,result),updated_at=? WHERE id=?`).run(patch.title ?? null, patch.description ?? null, patch.status ?? null, patch.priority ?? null, patch.assigneeAgentId ?? null, patch.roleId ?? null, patch.payload ? JSON.stringify(patch.payload) : null, patch.result === undefined ? null : JSON.stringify(patch.result), now(), req.params.id);
    res.json(database_js_1.db.prepare('SELECT * FROM tasks WHERE id=?').get(req.params.id));
});
exports.organizationRouter.post('/workflows', (req, res) => {
    const body = parse(workflowSchema, req.body, res);
    if (!body)
        return;
    const timestamp = now();
    const value = { id: id('workflow'), name: body.name, description: body.description, definition: JSON.stringify(body.definition), status: body.status, created_at: timestamp, updated_at: timestamp };
    database_js_1.db.prepare('INSERT INTO workflows (id,name,description,definition,status,created_at,updated_at) VALUES (@id,@name,@description,@definition,@status,@created_at,@updated_at)').run(value);
    res.status(201).json({ ...value, definition: body.definition });
});
exports.organizationRouter.get('/workflows', (_req, res) => {
    res.json(getMany('workflows').map(w => ({ ...w, definition: JSON.parse(w.definition) })));
});
exports.organizationRouter.post('/workflows/:id/run', (req, res) => {
    const workflow = database_js_1.db.prepare('SELECT * FROM workflows WHERE id=?').get(req.params.id);
    if (!workflow)
        return res.status(404).json({ error: 'Workflow not found' });
    const definition = JSON.parse(workflow.definition);
    const createdTasks = [];
    for (const [index, step] of definition.entries()) {
        const taskId = id('task');
        const timestamp = now();
        const agentId = step.agentId ?? null;
        const roleId = step.roleId ?? null;
        database_js_1.db.prepare('INSERT INTO tasks (id,title,description,status,priority,assignee_agent_id,role_id,payload,result,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(taskId, `${workflow.name} · Step ${index + 1}`, step.type, 'pending', 'normal', agentId, roleId, JSON.stringify({ workflowId: workflow.id, stepId: step.id ?? `step_${index + 1}`, resourceIds: step.resourceIds }), null, timestamp, timestamp);
        createdTasks.push(taskId);
    }
    res.status(201).json({ workflowId: workflow.id, runId: id('run'), tasks: createdTasks });
});
exports.organizationRouter.delete('/workflows/:id', (req, res) => {
    const existing = database_js_1.db.prepare('SELECT id FROM workflows WHERE id=?').get(req.params.id);
    if (!existing)
        return res.status(404).json({ error: 'Workflow not found' });
    database_js_1.db.prepare("DELETE FROM tasks WHERE payload LIKE ?").run(`%\"workflowId\":\"${req.params.id}\"%`);
    database_js_1.db.prepare('DELETE FROM workflows WHERE id=?').run(req.params.id);
    res.status(204).send();
});
exports.organizationRouter.post('/teams', (req, res) => {
    const body = parse(teamSchema, req.body, res);
    if (!body)
        return;
    for (const agentId of body.agentIds) {
        if (!database_js_1.db.prepare('SELECT 1 FROM agents WHERE id=?').get(agentId))
            return res.status(404).json({ error: `Agent not found: ${agentId}` });
    }
    const timestamp = now();
    const team = { id: id('team'), name: body.name, description: body.description, status: body.status, created_at: timestamp, updated_at: timestamp };
    try {
        database_js_1.db.prepare('INSERT INTO teams (id,name,description,status,created_at,updated_at) VALUES (@id,@name,@description,@status,@created_at,@updated_at)').run(team);
    }
    catch (error) {
        if (String(error).includes('UNIQUE'))
            return res.status(409).json({ error: 'Team name already exists' });
        throw error;
    }
    const insertMember = database_js_1.db.prepare('INSERT INTO team_members (team_id,agent_id,joined_at) VALUES (?,?,?)');
    for (const agentId of body.agentIds)
        insertMember.run(team.id, agentId, timestamp);
    res.status(201).json({ ...team, agentIds: body.agentIds });
});
exports.organizationRouter.get('/teams', (_req, res) => {
    const teams = database_js_1.db.prepare('SELECT * FROM teams ORDER BY created_at DESC').all();
    res.json(teams.map(team => {
        const members = database_js_1.db.prepare(`SELECT a.*, r.name AS role_name FROM team_members tm JOIN agents a ON a.id=tm.agent_id LEFT JOIN roles r ON r.id=a.role_id WHERE tm.team_id=?`).all(team.id);
        return { ...team, members: members.map(member => ({ ...member, roleId: member.role_id, isActive: Boolean(member.is_active) })) };
    }));
});
exports.organizationRouter.get('/teams/:id', (req, res) => {
    const team = database_js_1.db.prepare('SELECT * FROM teams WHERE id=?').get(req.params.id);
    if (!team)
        return res.status(404).json({ error: 'Team not found' });
    const members = database_js_1.db.prepare(`SELECT a.*, r.name AS role_name FROM team_members tm JOIN agents a ON a.id=tm.agent_id LEFT JOIN roles r ON r.id=a.role_id WHERE tm.team_id=?`).all(team.id);
    res.json({ ...team, members: members.map(member => ({ ...member, roleId: member.role_id, isActive: Boolean(member.is_active) })) });
});
exports.organizationRouter.delete('/teams/:id', (req, res) => {
    const result = database_js_1.db.prepare('DELETE FROM teams WHERE id=?').run(req.params.id);
    if (!result.changes)
        return res.status(404).json({ error: 'Team not found' });
    res.status(204).send();
});
