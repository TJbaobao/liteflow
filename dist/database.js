"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.db = void 0;
const better_sqlite3_1 = __importDefault(require("better-sqlite3"));
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const databasePath = process.env.DATABASE_PATH ?? './data/liteflow.db';
const absolutePath = node_path_1.default.resolve(databasePath);
node_fs_1.default.mkdirSync(node_path_1.default.dirname(absolutePath), { recursive: true });
exports.db = new better_sqlite3_1.default(absolutePath);
exports.db.pragma('journal_mode = WAL');
exports.db.pragma('foreign_keys = ON');
exports.db.exec(`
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
`);
const agentColumns = exports.db.prepare('PRAGMA table_info(agents)').all();
const existingAgentColumns = new Set(agentColumns.map(column => column.name));
if (!existingAgentColumns.has('health_url')) {
    exports.db.exec("ALTER TABLE agents ADD COLUMN health_url TEXT NOT NULL DEFAULT ''");
}
if (!existingAgentColumns.has('is_active')) {
    exports.db.exec("ALTER TABLE agents ADD COLUMN is_active INTEGER NOT NULL DEFAULT 0");
}
if (!existingAgentColumns.has('last_health_check')) {
    exports.db.exec('ALTER TABLE agents ADD COLUMN last_health_check TEXT');
}
if (!existingAgentColumns.has('health_message')) {
    exports.db.exec("ALTER TABLE agents ADD COLUMN health_message TEXT NOT NULL DEFAULT ''");
}
const probeColumns = exports.db.prepare('PRAGMA table_info(agents)').all();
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
]) {
    if (!existingProbeColumns.has(column))
        exports.db.exec(`ALTER TABLE agents ADD COLUMN ${column} ${definition}`);
}
// 客户端主动上报的智能体按“主机名:智能体标识”唯一，重复上报只更新同一条记录
exports.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_report_key ON agents(report_key) WHERE report_key IS NOT NULL');
const allowedRoles = [
    { id: 'role_product', name: '产品', description: '需求分析、产品规划与验收', permissions: ['需求管理', '产品规划', '验收评审'] },
    { id: 'role_development', name: '开发', description: '功能设计、开发与交付', permissions: ['代码开发', '技术设计', '构建部署'] },
    { id: 'role_test', name: '测试', description: '测试计划、用例与质量验证', permissions: ['测试计划', '用例管理', '缺陷跟踪'] },
    { id: 'role_operations', name: '运维', description: '环境运维、发布与监控', permissions: ['环境管理', '发布部署', '监控告警'] },
    { id: 'role_database', name: '数据库工程师', description: '数据库设计、管理与优化', permissions: ['数据库设计', '性能优化', '备份恢复'] }
];
const seedRole = exports.db.prepare('INSERT OR IGNORE INTO roles (id,name,description,permissions,created_at) VALUES (?,?,?,?,?)');
for (const role of allowedRoles) {
    seedRole.run(role.id, role.name, role.description, JSON.stringify(role.permissions), new Date().toISOString());
}
const rolePlaceholders = allowedRoles.map(() => '?').join(',');
exports.db.prepare(`UPDATE agents SET role_id=NULL WHERE role_id IS NOT NULL AND role_id NOT IN (${rolePlaceholders})`).run(...allowedRoles.map(role => role.id));
exports.db.prepare(`DELETE FROM roles WHERE name NOT IN (${rolePlaceholders})`).run(...allowedRoles.map(role => role.name));
