import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const databasePath = process.env.DATABASE_PATH ?? './data/liteflow.db';
const absolutePath = path.resolve(databasePath);
fs.mkdirSync(path.dirname(absolutePath), { recursive: true });

// 上传的资源文件和数据库放在同一个目录下，换数据库路径时文件目录也跟着换
export const dataDirectory = path.dirname(absolutePath);

export const db = new Database(absolutePath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  permissions TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'offline',
  role_id TEXT,
  role_ids TEXT NOT NULL DEFAULT '[]',
  metadata TEXT NOT NULL DEFAULT '{}',
  health_url TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 0,
  last_health_check TEXT,
  health_message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(role_id) REFERENCES roles(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS resources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'organization',
  owner_agent_id TEXT,
  content TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(owner_agent_id) REFERENCES agents(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  priority TEXT NOT NULL DEFAULT 'normal',
  assignee_agent_id TEXT,
  role_id TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(assignee_agent_id) REFERENCES agents(id) ON DELETE SET NULL,
  FOREIGN KEY(role_id) REFERENCES roles(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  definition TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  assets TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS team_members (
  team_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  PRIMARY KEY(team_id, agent_id),
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS team_workflows (
  team_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  bound_at TEXT NOT NULL,
  PRIMARY KEY(team_id, workflow_id),
  FOREIGN KEY(team_id) REFERENCES teams(id) ON DELETE CASCADE,
  FOREIGN KEY(workflow_id) REFERENCES workflows(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT '',
  agent_id TEXT,
  agent_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id);
`);

const agentColumns = db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
const existingAgentColumns = new Set(agentColumns.map(column => column.name));

if (!existingAgentColumns.has('health_url')) {
  db.exec("ALTER TABLE agents ADD COLUMN health_url TEXT NOT NULL DEFAULT ''");
}
if (!existingAgentColumns.has('is_active')) {
  db.exec("ALTER TABLE agents ADD COLUMN is_active INTEGER NOT NULL DEFAULT 0");
}
if (!existingAgentColumns.has('last_health_check')) {
  db.exec('ALTER TABLE agents ADD COLUMN last_health_check TEXT');
}
if (!existingAgentColumns.has('health_message')) {
  db.exec("ALTER TABLE agents ADD COLUMN health_message TEXT NOT NULL DEFAULT ''");
}

const probeColumns = db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
const existingProbeColumns = new Set(probeColumns.map(column => column.name));

for (const [column, definition] of [
  ['probe_method', "TEXT NOT NULL DEFAULT 'GET'"],
  ['probe_headers', "TEXT NOT NULL DEFAULT '{}'"],
  ['probe_timeout_ms', 'INTEGER NOT NULL DEFAULT 5000'],
  ['expected_status', 'INTEGER NOT NULL DEFAULT 200'],
  ['health_status_code', 'INTEGER'],
  ['health_latency_ms', 'INTEGER'],
  ['skills', "TEXT NOT NULL DEFAULT '[]'"],
  ['mcp_servers', "TEXT NOT NULL DEFAULT '[]'"],
  ['token_usage', "TEXT NOT NULL DEFAULT '{\"input\":0,\"output\":0,\"total\":0}'"],
  ['current_task_id', 'TEXT'],
  ['last_heartbeat_at', 'TEXT'],
  ['report_key', 'TEXT']
] as Array<[string, string]>) {
  if (!existingProbeColumns.has(column)) db.exec(`ALTER TABLE agents ADD COLUMN ${column} ${definition}`);
}

// 智能体的全部角色：角色 ID 的数组，第一个是主角色（role_id），一个智能体可以担任多个角色。
// 功能上线前的库只有 role_id，这里补上这一列；原有的角色在文件末尾统一补进 role_ids
if (!existingProbeColumns.has('role_ids')) {
  db.exec("ALTER TABLE agents ADD COLUMN role_ids TEXT NOT NULL DEFAULT '[]'");
}

// 客户端主动上报的智能体按“主机名:智能体标识”唯一，重复上报只更新同一条记录
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_report_key ON agents(report_key) WHERE report_key IS NOT NULL');

// 团队的资产（知识库、代码仓库等的地址）。功能上线前建的库没有这一列，启动时补上
const teamColumns = db.prepare('PRAGMA table_info(teams)').all() as Array<{ name: string }>;
if (!teamColumns.some(column => column.name === 'assets')) {
  db.exec("ALTER TABLE teams ADD COLUMN assets TEXT NOT NULL DEFAULT '[]'");
}

const allowedRoles = [
  { id: 'role_product', name: '产品', description: '需求分析、产品规划与验收', permissions: ['需求管理', '产品规划', '验收评审'] },
  { id: 'role_development', name: '开发', description: '功能设计、开发与交付', permissions: ['代码开发', '技术设计', '构建部署'] },
  { id: 'role_test', name: '测试', description: '测试计划、用例与质量验证', permissions: ['测试计划', '用例管理', '缺陷跟踪'] },
  { id: 'role_operations', name: '运维', description: '环境运维、发布与监控', permissions: ['环境管理', '发布部署', '监控告警'] },
  { id: 'role_database', name: '数据库工程师', description: '数据库设计、管理与优化', permissions: ['数据库设计', '性能优化', '备份恢复'] }
];

const seedRole = db.prepare('INSERT OR IGNORE INTO roles (id,name,description,permissions,created_at) VALUES (?,?,?,?,?)');
for (const role of allowedRoles) {
  seedRole.run(role.id, role.name, role.description, JSON.stringify(role.permissions), new Date().toISOString());
}

const rolePlaceholders = allowedRoles.map(() => '?').join(',');
db.prepare(`UPDATE agents SET role_id=NULL WHERE role_id IS NOT NULL AND role_id NOT IN (${rolePlaceholders})`).run(...allowedRoles.map(role => role.id));
db.prepare(`DELETE FROM roles WHERE name NOT IN (${rolePlaceholders})`).run(...allowedRoles.map(role => role.name));

// role_ids 里只留还存在的角色，主角色 role_id 排在第一个。只有 role_id 的旧记录在这里补进 role_ids
const existingRoleIds = new Set((db.prepare('SELECT id FROM roles').all() as Array<{ id: string }>).map(role => role.id));
const syncAgentRoles = db.prepare('UPDATE agents SET role_id=?,role_ids=? WHERE id=?');
for (const agent of db.prepare('SELECT id,role_id,role_ids FROM agents').all() as Array<{ id: string; role_id: string | null; role_ids: string }>) {
  let stored: unknown = [];
  try { stored = JSON.parse(agent.role_ids || '[]'); } catch { stored = []; }
  const roleIds = [...new Set(Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string' && existingRoleIds.has(item)) : [])];
  if (agent.role_id && existingRoleIds.has(agent.role_id) && !roleIds.includes(agent.role_id)) roleIds.unshift(agent.role_id);
  const encoded = JSON.stringify(roleIds);
  if (encoded !== agent.role_ids || (roleIds[0] ?? null) !== agent.role_id) syncAgentRoles.run(roleIds[0] ?? null, encoded, agent.id);
}
