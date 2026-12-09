import fs from 'node:fs';
import path from 'node:path';
import { zipSync } from 'fflate';
import { z } from 'zod';
import { dataDirectory } from './database.js';

// 公共资源库里由页面维护的两种类型：技能（一个目录）和 MCP 服务（一段配置）
export const RESOURCE_TYPES = ['skill', 'mcp'] as const;
export function isResourceType(type: unknown): type is 'skill' | 'mcp' {
  return (RESOURCE_TYPES as readonly string[]).includes(String(type));
}

const text = (max: number) => z.string().max(max).default('');
const nameList = (maxItems: number) => z.array(z.string().trim().min(1).max(200)).max(maxItems).default([]);

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// 相对用户主目录的目录：统一用斜杠分隔，每一段都不能是“.”或“..”
export const relativeDirSchema = z.string().max(200).regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/).refine(value => value.split('/').every(part => part !== '.' && part !== '..'));

// 客户端上报的技能：名称必填，说明和所在目录由新版本客户端附带
const reportedSkillFields = {
  description: z.string().max(400),
  dir: relativeDirSchema
};

// 客户端上报的 MCP 服务：环境变量和请求头只有名称，值始终留在本机
const reportedMcpFields = {
  transport: z.enum(['stdio', 'http', 'sse']),
  command: z.string().min(1).max(200),
  args: z.array(z.string().max(1000)).max(100),
  url: z.string().min(1).max(1000),
  // 必须像变量名或请求头名：不带等号和空白，避免把“名称=值”整个传上来
  env: z.array(z.string().max(200).regex(/^[^\s=]+$/)).max(100),
  headers: z.array(z.string().max(200).regex(/^[^\s=:]+$/)).max(50)
};

export const reportedSkillItem = z.union([z.string().min(1).max(200), z.looseObject({ name: z.string().min(1).max(200) })]);
export const reportedMcpItem = z.union([z.string().min(1).max(200), z.looseObject({ name: z.string().min(1).max(200) })]);

export type ReportedSkill = { name: string; description: string; dir?: string; status: 'available' };
export type ReportedMcp = { name: string; endpoint: string; status: 'unknown' } & Record<string, unknown>;

// 每个字段单独校验：某个字段不合要求只是不采用它，不影响其他字段，也不让整条上报失败
function pickFields(fields: Record<string, z.ZodTypeAny>, record: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(fields)) {
    const parsed = schema.safeParse(record[key]);
    if (parsed.success) picked[key] = parsed.data;
  }
  return picked;
}

export function normalizeReportedSkill(item: unknown): ReportedSkill {
  const record = asObject(item);
  const { description, dir } = pickFields(reportedSkillFields, record);
  return {
    name: typeof item === 'string' ? item : String(record.name ?? ''),
    description: typeof description === 'string' ? description : '',
    ...(typeof dir === 'string' && dir ? { dir } : {}),
    status: 'available'
  };
}

export function normalizeReportedMcp(item: unknown): ReportedMcp {
  const record = asObject(item);
  const { transport, command, args, url, env, headers } = pickFields(reportedMcpFields, record);
  const remote = transport !== undefined && transport !== 'stdio';
  return {
    name: typeof item === 'string' ? item : String(record.name ?? ''),
    // 远程服务的地址沿用原有的 endpoint 字段
    endpoint: remote && typeof url === 'string' ? url : '',
    status: 'unknown',
    ...(transport ? { transport } : {}),
    ...(command ? { command } : {}),
    ...(Array.isArray(args) && args.length ? { args } : {}),
    ...(remote && url ? { url } : {}),
    ...(Array.isArray(env) && env.length ? { env } : {}),
    ...(Array.isArray(headers) && headers.length ? { headers } : {})
  };
}

// 页面或接口直接读写智能体时，技能和 MCP 条目可以带上同样的安装信息
export const agentSkillItemSchema = z.object({
  name: z.string(),
  description: z.string().default(''),
  dir: z.string().max(200).optional(),
  status: z.enum(['available', 'disabled']).default('available')
});

export const agentMcpItemSchema = z.object({
  name: z.string(),
  endpoint: z.string().default(''),
  status: z.enum(['connected', 'disconnected', 'unknown']).default('unknown'),
  transport: z.enum(['stdio', 'http', 'sse']).optional(),
  command: z.string().max(200).optional(),
  args: z.array(z.string()).max(100).optional(),
  env: z.array(z.string()).max(100).optional(),
  headers: z.array(z.string()).max(50).optional()
});

const holderSchema = z.object({
  hostname: z.string().trim().min(1).max(253),
  agentKey: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  agentName: text(80),
  dir: relativeDirSchema.optional()
});

const skillContentInput = z.object({
  description: text(2000),
  repoUrl: text(500),
  install: text(4000),
  source: holderSchema.nullable().optional()
});

const mcpContentInput = z.object({
  description: text(2000),
  transport: z.enum(['stdio', 'http', 'sse']),
  command: text(200),
  args: z.array(z.string().max(1000)).max(100).default([]),
  url: text(1000),
  env: nameList(100),
  headers: nameList(50),
  install: text(4000)
});

// Skill 上传和安装时目录名就是资源名称，所以名称必须是一个合法的目录名
export function resourceNameError(type: string, name: string): string {
  if (type !== 'skill') return '';
  if (name.length > 100) return 'Skill 名称不能超过 100 个字符';
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name) || name === '.' || name === '..' || /[. ]$/.test(name)) {
    return 'Skill 名称不能包含 \\ / : * ? " < > |，也不能以点或空格结尾';
  }
  return '';
}

// 校验页面或接口提交的资源内容；不符合要求时返回原因
export function parseResourceContent(type: string, content: unknown): { content: Record<string, unknown>; error: string } {
  if (!isResourceType(type)) return { content: asObject(content), error: '' };
  const issue = (error: z.ZodError) => `资源内容格式不正确：${error.issues[0]?.path.join('.') || ''} ${error.issues[0]?.message || ''}`.trim();
  if (type === 'skill') {
    const result = skillContentInput.safeParse(asObject(content));
    if (!result.success) return { content: {}, error: issue(result.error) };
    const { source, ...rest } = result.data;
    return { content: { ...rest, ...(source ? { source } : {}) }, error: '' };
  }
  const result = mcpContentInput.safeParse(asObject(content));
  if (!result.success) return { content: {}, error: issue(result.error) };
  const mcp = result.data;
  const local = mcp.transport === 'stdio';
  if (local && !mcp.command.trim()) return { content: {}, error: '本地启动的 MCP 服务需要填写启动命令' };
  if (!local && !/^https?:\/\/\S+$/.test(mcp.url.trim())) return { content: {}, error: '远程 MCP 服务需要填写以 http:// 或 https:// 开头的地址' };
  if (mcp.env.some(item => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item))) return { content: {}, error: '环境变量只填变量名，例如 API_KEY，不要带值' };
  if (mcp.headers.some(item => !/^[A-Za-z0-9-]+$/.test(item))) return { content: {}, error: '请求头只填名称，例如 Authorization，不要带值' };
  return {
    content: {
      ...mcp,
      description: mcp.description.trim(),
      command: local ? mcp.command.trim() : '',
      args: local ? mcp.args.map(arg => arg.trim()).filter(Boolean) : [],
      url: local ? '' : mcp.url.trim(),
      // 请求头只对远程服务有意义：表单里从远程改成命令行启动后，隐藏的请求头输入框还留着内容，保存时去掉
      headers: local ? [] : mcp.headers,
      install: mcp.install.trim()
    },
    error: ''
  };
}

export type SkillFileStatus = 'none' | 'pending' | 'ready' | 'failed';
export interface SkillFileState {
  status: SkillFileStatus; count: number; size: number; error: string;
  uploadedFrom: string; uploadedAt: string; requestedAt: string;
}

const FILE_STATUSES: SkillFileStatus[] = ['none', 'pending', 'ready', 'failed'];

export function emptySkillFileState(): SkillFileState {
  return { status: 'none', count: 0, size: 0, error: '', uploadedFrom: '', uploadedAt: '', requestedAt: '' };
}

// 新建的技能资源都带一份文件状态；这个字段只由服务端在收到客户端上传后改写
export function withEmptyFileState(content: Record<string, unknown>): Record<string, unknown> {
  return { ...content, files: emptySkillFileState() };
}

// 登记一次“等待某台机器上传文件”：记下来源，文件状态回到等待上传
export function withUploadRequest(content: Record<string, unknown>, holder: { hostname: string; agentKey: string; agentName: string; dir?: string }, timestamp: string): Record<string, unknown> {
  const { hostname, agentKey, agentName, dir } = holder;
  return {
    ...content,
    source: { hostname, agentKey, agentName, ...(dir ? { dir } : {}) },
    files: { ...emptySkillFileState(), status: 'pending', requestedAt: timestamp }
  };
}

export function skillFileState(content: Record<string, unknown>): SkillFileState {
  const stored = asObject(content.files);
  return {
    status: FILE_STATUSES.includes(stored.status as SkillFileStatus) ? stored.status as SkillFileStatus : 'none',
    count: Number(stored.count) || 0,
    size: Number(stored.size) || 0,
    error: String(stored.error ?? ''),
    uploadedFrom: String(stored.uploadedFrom ?? ''),
    uploadedAt: String(stored.uploadedAt ?? ''),
    requestedAt: String(stored.requestedAt ?? '')
  };
}

export function skillSource(content: Record<string, unknown>) {
  const source = asObject(content.source);
  return { hostname: String(source.hostname ?? ''), agentKey: String(source.agentKey ?? ''), agentName: String(source.agentName ?? ''), dir: String(source.dir ?? '') };
}

export interface Holder {
  agentId: string; agentName: string; hostname: string; agentKey: string; dir: string; online: boolean;
}

type CapabilityAgent = { id: string; name: string; status: string; metadata: unknown; skills: unknown; mcp_servers: unknown };

// 数据库里这几列存的是 JSON 文本
function jsonValue(value: unknown, fallback: unknown): unknown {
  if (typeof value !== 'string') return value ?? fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function jsonArray(value: unknown): unknown[] {
  const parsed = jsonValue(value, []);
  return Array.isArray(parsed) ? parsed : [];
}

// “谁有”：按名称匹配各智能体上报的技能或 MCP 列表，在线的排在前面
export function capabilityHolders(type: unknown, name: string, agents: CapabilityAgent[]): Holder[] {
  if (!isResourceType(type)) return [];
  const column = type === 'skill' ? 'skills' : 'mcp_servers';
  return agents.flatMap(agent => {
    const items = jsonArray(agent[column]);
    const item = items.find(entry => (typeof entry === 'string' ? entry : String(asObject(entry).name ?? '')) === name);
    if (item === undefined) return [];
    const metadata = asObject(jsonValue(agent.metadata, {}));
    return [{
      agentId: agent.id,
      agentName: agent.name,
      hostname: String(metadata.hostname ?? ''),
      agentKey: String(metadata.agentKey ?? ''),
      dir: typeof item === 'object' && item !== null ? String(asObject(item).dir ?? '') : '',
      online: agent.status === 'online' || agent.status === 'busy'
    }];
  }).sort((a, b) => Number(b.online) - Number(a.online) || a.agentName.localeCompare(b.agentName));
}

export interface Capability {
  type: 'skill' | 'mcp';
  name: string;
  description: string;
  holders: Holder[];
  // MCP 的启动定义或技能的所在目录，取第一个带定义的持有者
  definition: Record<string, unknown> | null;
  resourceId: string | null;
}

// 各机器上报的全部技能和 MCP，按名称合并；已上架的带着资源 id
export function capabilityInventory(agents: CapabilityAgent[], resources: Array<{ id: string; type: string; name: string }>): Capability[] {
  const listed = new Map(resources.map(resource => [`${resource.type}:${resource.name}`, resource.id]));
  const inventory: Capability[] = [];
  for (const type of RESOURCE_TYPES) {
    const column = type === 'skill' ? 'skills' : 'mcp_servers';
    const names = new Set<string>();
    const details = new Map<string, Record<string, unknown>>();
    for (const agent of agents) {
      for (const item of jsonArray(agent[column])) {
        const record = asObject(item);
        const name = typeof item === 'string' ? item : String(record.name ?? '');
        if (!name) continue;
        names.add(name);
        const known = details.get(name);
        // 优先保留带启动定义（MCP）或带说明和目录（技能）的版本
        if (!known || Object.keys(record).length > Object.keys(known).length) details.set(name, record);
      }
    }
    for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
      const definition = details.get(name) ?? {};
      inventory.push({
        type,
        name,
        description: type === 'skill' ? String(definition.description ?? '') : '',
        holders: capabilityHolders(type, name, agents),
        definition: Object.keys(definition).length > 1 ? definition : null,
        resourceId: listed.get(`${type}:${name}`) ?? null
      });
    }
  }
  return inventory;
}

// 这台主机下次上报时要上传的技能文件请求
export function pendingSkillUploads(resources: Array<{ id: string; name: string; type: string; content: unknown }>, hostname: string) {
  return resources.flatMap(resource => {
    if (resource.type !== 'skill') return [];
    // 资源行里的 content 是 JSON 文本
    const content = asObject(jsonValue(resource.content, {}));
    const source = asObject(content.source);
    if (skillFileState(content).status !== 'pending' || source.hostname !== hostname) return [];
    return [{ resourceId: resource.id, skill: resource.name, agentKey: String(source.agentKey ?? ''), dir: String(source.dir ?? '') }];
  });
}

const SECRET_PLACEHOLDER = '<在本机填写>';

type McpFormat = 'codex' | 'claude' | 'cursor' | 'copilot' | 'gemini' | 'qwen' | 'opencode' | 'zcode';

// 各智能体读取技能和 MCP 配置的位置与写法，2026-12 按各家官方文档核对过；位置与客户端内置清单（client/src/localAgents.js）一致
const AGENT_TARGETS: Array<{
  key: string; name: string; skillsDir: string; sharedSkillsDir: boolean; mcpFile: string; mcpFormat: McpFormat;
}> = [
  { key: 'codex', name: 'Codex', skillsDir: '~/.agents/skills', sharedSkillsDir: false, mcpFile: '~/.codex/config.toml', mcpFormat: 'codex' },
  { key: 'claude-code', name: 'Claude Code', skillsDir: '~/.claude/skills', sharedSkillsDir: false, mcpFile: '~/.claude.json', mcpFormat: 'claude' },
  { key: 'cursor', name: 'Cursor', skillsDir: '~/.cursor/skills', sharedSkillsDir: true, mcpFile: '~/.cursor/mcp.json', mcpFormat: 'cursor' },
  { key: 'copilot', name: 'GitHub Copilot', skillsDir: '~/.copilot/skills', sharedSkillsDir: true, mcpFile: '~/.copilot/mcp-config.json', mcpFormat: 'copilot' },
  { key: 'gemini', name: 'Gemini CLI', skillsDir: '~/.gemini/skills', sharedSkillsDir: true, mcpFile: '~/.gemini/settings.json', mcpFormat: 'gemini' },
  { key: 'opencode', name: 'OpenCode', skillsDir: '~/.config/opencode/skills', sharedSkillsDir: true, mcpFile: '~/.config/opencode/opencode.json', mcpFormat: 'opencode' },
  { key: 'qwen', name: 'Qwen Code', skillsDir: '~/.qwen/skills', sharedSkillsDir: true, mcpFile: '~/.qwen/settings.json', mcpFormat: 'qwen' },
  { key: 'zcode', name: 'ZCode', skillsDir: '~/.zcode/skills', sharedSkillsDir: false, mcpFile: '~/.zcode/cli/config.json', mcpFormat: 'zcode' }
];

export interface InstallTarget {
  agentKey: string; agentName: string; target: string; snippet: string; command: string; notes: string;
}

export interface McpDefinition {
  transport: 'stdio' | 'http' | 'sse'; command: string; args: string[]; url: string; env: string[]; headers: string[];
}

// JSON 字符串字面量的转义规则和 TOML 基本字符串一致
const tomlString = (value: string) => JSON.stringify(value);
const tomlKey = (value: string) => (/^[A-Za-z0-9_-]+$/.test(value) ? value : JSON.stringify(value));
const prettyJson = (value: unknown) => JSON.stringify(value, null, 2);

// 命令行参数里有空格或特殊字符时，按 bash 的写法加上单引号
function shellArg(value: string) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
const shellCommand = (parts: string[]) => parts.map(shellArg).join(' ');

function mcpInstall(mcp: McpDefinition, name: string, format: McpFormat): { target: string; snippet: string; command: string; notes: string } {
  const local = mcp.transport === 'stdio';
  const remoteType = mcp.transport === 'sse' ? 'sse' : 'http';
  const placeholder = (names: string[]) => Object.fromEntries(names.map(key => [key, SECRET_PLACEHOLDER]));
  const env = placeholder(mcp.env);
  const headers = placeholder(mcp.headers);
  const executable = [mcp.command, ...mcp.args];
  const envFlag = (flag: string) => mcp.env.map(key => ` ${flag} ${shellArg(`${key}=${SECRET_PLACEHOLDER}`)}`).join('');
  // 远程服务的环境变量：Codex 只能指定一个放令牌的变量，其他智能体的配置里没有环境变量的位置。用不上的变量名写进说明，不悄悄丢掉
  const unusedEnv = local ? [] : mcp.env.slice(format === 'codex' ? 1 : 0);
  const envNote = unusedEnv.length ? `这个服务还用到环境变量 ${unusedEnv.join('、')}，上面的配置里没有它们的位置，请按服务自己的说明在本机设置。` : '';
  switch (format) {
    case 'codex': {
      const table = `[mcp_servers.${tomlKey(name)}]`;
      const lines = local
        ? [table, `command = ${tomlString(mcp.command)}`, `args = [${mcp.args.map(tomlString).join(', ')}]`, ...(mcp.env.length ? ['', `[mcp_servers.${tomlKey(name)}.env]`, ...mcp.env.map(key => `${tomlKey(key)} = ${tomlString(SECRET_PLACEHOLDER)}`)] : [])]
        : [
          table, `url = ${tomlString(mcp.url)}`,
          // 远程服务的令牌通过 bearer_token_env_var 指定的环境变量传入
          ...(mcp.env.length ? [`bearer_token_env_var = ${tomlString(mcp.env[0])}`] : []),
          ...(mcp.headers.length ? [`http_headers = { ${mcp.headers.map(key => `${tomlKey(key)} = ${tomlString(SECRET_PLACEHOLDER)}`).join(', ')} }`] : [])
        ];
      const command = local
        ? `codex mcp add ${shellArg(name)}${envFlag('--env')} -- ${shellCommand(executable)}`
        : `codex mcp add ${shellArg(name)} --url ${shellArg(mcp.url)}${mcp.env.length ? ` --bearer-token-env-var ${shellArg(mcp.env[0])}` : ''}`;
      return { target: '追加到 ~/.codex/config.toml', snippet: lines.join('\n'), command, notes: envNote };
    }
    case 'claude': {
      const config = local
        ? { command: mcp.command, args: mcp.args, ...(mcp.env.length ? { env } : {}) }
        : { type: remoteType, url: mcp.url, ...(mcp.headers.length ? { headers } : {}) };
      // 远程服务必须写 type；不写 --scope user 时默认是项目级，配置会落到当前项目下
      const command = local
        ? `claude mcp add --scope user ${shellArg(name)}${envFlag('-e')} -- ${shellCommand(executable)}`
        : `claude mcp add --transport ${remoteType} --scope user ${shellArg(name)} ${shellArg(mcp.url)}`;
      return { target: '写入 ~/.claude.json 的 mcpServers', snippet: prettyJson({ mcpServers: { [name]: config } }), command, notes: envNote };
    }
    case 'cursor': {
      // 配置里不写 type：有 command 是本地启动，有 url 是远程
      const config = local ? { command: mcp.command, args: mcp.args, ...(mcp.env.length ? { env } : {}) } : { url: mcp.url, ...(mcp.headers.length ? { headers } : {}) };
      return { target: '写入 ~/.cursor/mcp.json', snippet: prettyJson({ mcpServers: { [name]: config } }), command: '', notes: envNote };
    }
    case 'copilot': {
      const config = local
        ? { type: 'local', command: mcp.command, args: mcp.args, ...(mcp.env.length ? { env } : {}) }
        : { type: remoteType, url: mcp.url, ...(mcp.headers.length ? { headers } : {}) };
      const command = local
        ? `copilot mcp add ${shellArg(name)}${envFlag('--env')} -- ${shellCommand(executable)}`
        : `copilot mcp add --transport ${remoteType} ${shellArg(name)} ${shellArg(mcp.url)}`;
      return { target: '写入 ~/.copilot/mcp-config.json', snippet: prettyJson({ mcpServers: { [name]: config } }), command, notes: envNote };
    }
    case 'gemini':
    case 'qwen': {
      // 配置里不写 type：httpUrl 是 HTTP，url 是 SSE
      const config = local
        ? { command: mcp.command, args: mcp.args, ...(mcp.env.length ? { env } : {}) }
        : { ...(remoteType === 'http' ? { httpUrl: mcp.url } : { url: mcp.url }), ...(mcp.headers.length ? { headers } : {}) };
      // Gemini CLI 的 mcp add 默认是项目级，Qwen Code 默认就是用户级
      const prefix = format === 'gemini' ? 'gemini mcp add --scope user' : 'qwen mcp add';
      const command = local
        ? `${prefix} ${shellArg(name)}${envFlag('-e')} -- ${shellCommand(executable)}`
        : `${prefix} --transport ${remoteType} ${shellArg(name)} ${shellArg(mcp.url)}`;
      return { target: `写入 ${format === 'gemini' ? '~/.gemini' : '~/.qwen'}/settings.json`, snippet: prettyJson({ mcpServers: { [name]: config } }), command, notes: envNote };
    }
    case 'opencode': {
      // 新版把服务放在 mcp.servers 下；命令和参数是同一个数组，环境变量叫 environment
      const config = local
        ? { type: 'local', command: executable, ...(mcp.env.length ? { environment: env } : {}) }
        : { type: 'remote', url: mcp.url, ...(mcp.headers.length ? { headers } : {}) };
      const command = local
        ? `opencode mcp add --global ${shellArg(name)}${envFlag('--env')} -- ${shellCommand(executable)}`
        : `opencode mcp add --global ${shellArg(name)} --url ${shellArg(mcp.url)}`;
      return { target: '写入 ~/.config/opencode/opencode.json', snippet: prettyJson({ mcp: { servers: { [name]: config } } }), command, notes: envNote };
    }
    default: {
      const config = local
        ? { command: mcp.command, args: mcp.args, ...(mcp.env.length ? { env } : {}) }
        : { url: mcp.url, ...(mcp.headers.length ? { headers } : {}) };
      return { target: '写入 ~/.zcode/cli/config.json', snippet: prettyJson({ mcp: { servers: { [name]: config } } }), command: '', notes: [local ? '' : 'ZCode 的官方文档没有给出远程服务的写法，建议在它的设置界面里添加', envNote].filter(Boolean).join('；') };
    }
  }
}

// 给人或智能体照着安装的内容：按目标智能体列出存放位置、配置片段和可用的命令
export function installOptions(resource: { id: string; type: string; name: string; content: unknown }): Record<string, unknown> | null {
  if (!isResourceType(resource.type)) return null;
  const content = asObject(resource.content);
  if (resource.type === 'skill') {
    const files = skillFileState(content);
    return {
      kind: 'skill',
      // 相对路径由调用方拼上主服务地址；下载需要带令牌
      archivePath: files.status === 'ready' ? `/api/resources/${encodeURIComponent(resource.id)}/archive` : null,
      files,
      steps: `下载压缩包后解压到目标智能体的技能目录，得到 ${resource.name}/SKILL.md；环境变量或依赖按说明在本机补齐`,
      targets: AGENT_TARGETS.map(target => ({
        agentKey: target.key,
        agentName: target.name,
        target: `${target.skillsDir}/${resource.name}/`,
        snippet: '',
        command: '',
        notes: target.sharedSkillsDir ? '也可以放到各智能体共用的 ~/.agents/skills' : ''
      }))
    };
  }
  const mcp: McpDefinition = {
    transport: content.transport === 'http' || content.transport === 'sse' ? content.transport : 'stdio',
    command: String(content.command ?? ''),
    args: Array.isArray(content.args) ? content.args.map(String) : [],
    url: String(content.url ?? ''),
    env: Array.isArray(content.env) ? content.env.map(String) : [],
    headers: Array.isArray(content.headers) ? content.headers.map(String) : []
  };
  const targets: InstallTarget[] = AGENT_TARGETS.map(target => {
    const install = mcpInstall(mcp, resource.name, target.mcpFormat);
    return { agentKey: target.key, agentName: target.name, target: install.target, snippet: install.snippet, command: install.command, notes: install.notes };
  });
  return { kind: 'mcp', definition: mcp, targets };
}

export const resourcesDirectory = path.join(dataDirectory, 'resources');
export const SKILL_FILE_LIMITS = { maxFiles: 300, maxTotalBytes: 20 * 1024 * 1024, maxFileBytes: 5 * 1024 * 1024 };
// 上传请求是 JSON，文件内容按 base64 放在里面，所以请求体的上限比文件总大小的上限宽一些
export const MAX_UPLOAD_REQUEST_BYTES = 40 * 1024 * 1024;

export function isResourceUploadPath(pathname: string) {
  return /^\/api\/resources\/[^/]+\/files$/.test(pathname);
}

// 相对路径：统一成斜杠分隔，不允许回到上级目录、绝对路径和文件名里不允许的字符
export function safeRelativePath(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 240) return null;
  const parts = value.replace(/\\/g, '/').split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[<>:"|?*\u0000-\u001f]/.test(part) || /[. ]$/.test(part))) return null;
  return parts.join('/');
}

function resourceDirectory(resourceId: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(resourceId)) throw new Error('Invalid resource id');
  return path.join(resourcesDirectory, resourceId);
}

const uploadFileSchema = z.object({
  path: z.string().min(1).max(240),
  encoding: z.enum(['utf8', 'base64']),
  content: z.string()
});

// 校验客户端上传的技能文件并解码；有任何一项不合要求就整体拒绝
export function prepareSkillUpload(files: unknown): { entries: Array<{ path: string; data: Buffer }>; error: string } {
  const fail = (error: string) => ({ entries: [] as Array<{ path: string; data: Buffer }>, error });
  if (!Array.isArray(files) || !files.length) return fail('上传的内容里没有文件');
  if (files.length > SKILL_FILE_LIMITS.maxFiles) return fail(`文件数量超过上限（最多 ${SKILL_FILE_LIMITS.maxFiles} 个）`);
  const entries: Array<{ path: string; data: Buffer }> = [];
  const seen = new Set<string>();
  let total = 0;
  for (const item of files) {
    const parsed = uploadFileSchema.safeParse(item);
    if (!parsed.success) return fail('上传的文件格式不正确');
    const safePath = safeRelativePath(parsed.data.path);
    if (!safePath) return fail(`文件路径不合法：${parsed.data.path}`);
    if (seen.has(safePath)) return fail(`文件路径重复：${safePath}`);
    seen.add(safePath);
    if (parsed.data.encoding === 'base64' && !/^[A-Za-z0-9+/]*={0,2}$/.test(parsed.data.content)) return fail(`文件内容不是有效的 base64：${safePath}`);
    const data = Buffer.from(parsed.data.content, parsed.data.encoding);
    if (data.length > SKILL_FILE_LIMITS.maxFileBytes) return fail(`单个文件超过上限（最多 ${SKILL_FILE_LIMITS.maxFileBytes / 1024 / 1024} MB）：${safePath}`);
    total += data.length;
    if (total > SKILL_FILE_LIMITS.maxTotalBytes) return fail(`文件总大小超过上限（最多 ${SKILL_FILE_LIMITS.maxTotalBytes / 1024 / 1024} MB）`);
    entries.push({ path: safePath, data });
  }
  return { entries, error: '' };
}

// 先写进临时目录，全部成功后再整体换上，避免留下传了一半的目录
export function storeSkillFiles(resourceId: string, entries: Array<{ path: string; data: Buffer }>) {
  fs.mkdirSync(resourcesDirectory, { recursive: true });
  const staging = path.join(resourcesDirectory, `.${resourceId}.${process.pid}.partial`);
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    for (const entry of entries) {
      const target = path.join(staging, ...entry.path.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, entry.data);
    }
    const final = resourceDirectory(resourceId);
    fs.rmSync(final, { recursive: true, force: true });
    fs.renameSync(staging, final);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export function removeSkillFiles(resourceId: string) {
  if (/^[A-Za-z0-9_-]+$/.test(resourceId)) fs.rmSync(resourceDirectory(resourceId), { recursive: true, force: true });
}

export interface SkillFileEntry { path: string; size: number; modifiedAt: string }

export function listSkillFiles(resourceId: string): SkillFileEntry[] | null {
  const root = resourceDirectory(resourceId);
  if (!fs.existsSync(root)) return null;
  const entries: SkillFileEntry[] = [];
  const walk = (directory: string, prefix: string) => {
    for (const item of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) walk(path.join(directory, item.name), relative);
      else if (item.isFile()) {
        const stats = fs.statSync(path.join(directory, item.name));
        entries.push({ path: relative, size: stats.size, modifiedAt: stats.mtime.toISOString() });
      }
    }
  };
  walk(root, '');
  return entries;
}

// 读取已上传的一个文件；路径限定在这个资源的目录内
export function readSkillFile(resourceId: string, relativePath: unknown): { entry: SkillFileEntry; data: Buffer } | null {
  const safePath = safeRelativePath(relativePath);
  if (!safePath) return null;
  const root = resourceDirectory(resourceId);
  const target = path.resolve(root, ...safePath.split('/'));
  if (!target.startsWith(root + path.sep)) return null;
  let stats: fs.Stats;
  try { stats = fs.statSync(target); } catch { return null; }
  if (!stats.isFile()) return null;
  return { entry: { path: safePath, size: stats.size, modifiedAt: stats.mtime.toISOString() }, data: fs.readFileSync(target) };
}

export function zipSkillFiles(resourceId: string, skillName: string): Buffer | null {
  const entries = listSkillFiles(resourceId);
  if (!entries) return null;
  const files: Record<string, Uint8Array> = {};
  for (const entry of entries) {
    const file = readSkillFile(resourceId, entry.path);
    // 压缩包里带上以技能命名的顶层目录，解压后直接得到一个技能目录
    if (file) files[`${skillName}/${entry.path}`] = new Uint8Array(file.data);
  }
  return Buffer.from(zipSync(files));
}
