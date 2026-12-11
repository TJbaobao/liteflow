import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { isPackaged } from './runtime.js';
import { parseToml } from './toml.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const home = os.homedir();
const MAX_NAMES = 500;
// 技能说明只保留开头这么多字符，上报内容不至于太大
const MAX_DESCRIPTION = 200;

// 内置清单：描述每种本机智能体的识别方式，以及技能目录和 MCP 配置的位置
export const AGENT_CATALOG = [
  {
    key: 'codex', name: 'Codex', commands: ['codex'], configDirs: ['.codex'], process: /\bcodex\b/i,
    skillsDirs: ['.codex/skills', '.agents/skills'],
    mcpConfigs: [{ file: '.codex/config.toml', format: 'toml' }]
  },
  {
    key: 'claude-code', name: 'Claude Code', commands: ['claude'], configDirs: ['.claude'], process: /\bclaude\b/i,
    skillsDirs: ['.claude/skills', '.agents/skills'],
    mcpConfigs: [{ file: '.claude.json', format: 'claude-json' }, { file: '.claude/settings.json', format: 'json', key: 'mcpServers' }]
  },
  {
    key: 'cursor', name: 'Cursor', commands: ['cursor', 'cursor-agent'], configDirs: ['.cursor'], process: /\bcursor\b/i,
    skillsDirs: ['.cursor/skills'],
    mcpConfigs: [{ file: '.cursor/mcp.json', format: 'json', key: 'mcpServers' }]
  },
  {
    key: 'copilot', name: 'GitHub Copilot', commands: ['copilot'], configDirs: ['.copilot'], process: /\bcopilot\b/i,
    skillsDirs: ['.copilot/skills'],
    mcpConfigs: [{ file: '.copilot/mcp-config.json', format: 'json', key: 'mcpServers' }, { file: '.config/github-copilot/mcp-config.json', format: 'json', key: 'mcpServers' }]
  },
  {
    key: 'gemini', name: 'Gemini CLI', commands: ['gemini'], configDirs: ['.gemini'], process: /\bgemini\b/i,
    skillsDirs: ['.gemini/skills'],
    // url 表示 SSE、httpUrl 表示 HTTP，没有 type 字段
    mcpConfigs: [{ file: '.gemini/settings.json', format: 'json', key: 'mcpServers', urlIsSse: true }]
  },
  {
    key: 'zcode', name: 'ZCode', commands: ['zcode'], configDirs: ['.zcode'], process: /\bzcode\b/i,
    skillsDirs: ['.zcode/skills'],
    // key 可以用点分多层
    mcpConfigs: [{ file: '.zcode/cli/config.json', format: 'json', key: 'mcp.servers' }]
  },
  {
    key: 'opencode', name: 'OpenCode', commands: ['opencode'], configDirs: ['.config/opencode', '.opencode'], process: /\bopencode\b/i,
    skillsDirs: ['.config/opencode/skills', '.opencode/skills'],
    // 新版把服务放在 mcp.servers 下，旧版直接放在 mcp 下
    mcpConfigs: [
      { file: '.config/opencode/opencode.json', format: 'json', key: 'mcp.servers', fallbackKey: 'mcp' },
      { file: '.config/opencode/opencode.jsonc', format: 'jsonc', key: 'mcp.servers', fallbackKey: 'mcp' }
    ]
  },
  {
    key: 'qwen', name: 'Qwen Code', commands: ['qwen'], configDirs: ['.qwen'], process: /\bqwen\b/i,
    skillsDirs: ['.qwen/skills'],
    mcpConfigs: [{ file: '.qwen/settings.json', format: 'json', key: 'mcpServers', urlIsSse: true }]
  }
];

const WINDOWS_PROCESS_FILTER = "Name='node.exe' OR Name LIKE '%codex%' OR Name LIKE '%claude%' OR Name LIKE '%cursor%' OR Name LIKE '%copilot%' OR Name LIKE '%gemini%' OR Name LIKE '%zcode%' OR Name LIKE '%opencode%' OR Name LIKE '%qwen%'";
const versionCache = new Map();

// 在 PATH 上查找命令，返回找到的完整路径；找不到返回空字符串
export function findOnPath(command) {
  const directories = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, command + extension);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* 这个位置没有就继续找 */ }
    }
  }
  return '';
}

// 列出候选进程的“程序名 + 命令行”。读取失败时退回到只取程序名，不影响其他检查。
async function listProcesses() {
  if (process.platform === 'win32') {
    try {
      const script = `@(Get-CimInstance Win32_Process -Filter "${WINDOWS_PROCESS_FILTER}" | Where-Object { $_.CommandLine } | Select-Object Name,CommandLine | ConvertTo-Json -Compress)`;
      const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 20000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      const parsed = JSON.parse(stdout);
      return (Array.isArray(parsed) ? parsed : parsed ? [parsed] : []).map(item => `${item.Name} ${item.CommandLine}`);
    } catch (error) {
      console.warn(`[LiteFlow Client] 进程命令行读取失败，仅按程序名判断：${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
      try {
        const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], { timeout: 20000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
        return stdout.split(/\r?\n/).map(line => line.split('","')[0]?.replace(/^"/, '')).filter(Boolean);
      } catch {
        return [];
      }
    }
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-axo', 'args='], { timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
    return stdout.split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

// 只在命令行的前几个片段里匹配，避免把参数里恰好出现的路径当成该智能体在运行
function commandHead(line) {
  return (line.match(/"[^"]*"|\S+/g) || []).slice(0, 3).join(' ').replace(/"/g, '');
}

// 版本只查一次并在后台缓存，不阻塞扫描；查询失败或超时记为空
function versionOf(entry) {
  const command = entry.commands.find(name => findOnPath(name));
  if (!command) return { command, path: '', version: '' };
  if (!versionCache.has(entry.key)) {
    versionCache.set(entry.key, '');
    execAsync(`${command} --version`, { timeout: 10000, windowsHide: true }).then(({ stdout }) => {
      versionCache.set(entry.key, (stdout.trim().split(/\r?\n/).pop() || '').slice(0, 64));
    }).catch(() => {});
  }
  return { command, path: findOnPath(command), version: versionCache.get(entry.key) };
}

// 技能说明取 SKILL.md 开头 description 字段：支持单行、加引号，以及 > 和 | 两种多行写法
function skillDescription(directory) {
  let text;
  try {
    const handle = fs.openSync(path.join(directory, 'SKILL.md'), 'r');
    const buffer = Buffer.alloc(8192);
    const length = fs.readSync(handle, buffer, 0, buffer.length, 0);
    fs.closeSync(handle);
    text = buffer.subarray(0, length).toString('utf8');
  } catch {
    return '';
  }
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (lines[0]?.trim() !== '---' || end < 0) return '';
  const fields = lines.slice(1, end);
  const start = fields.findIndex(line => /^description\s*:/.test(line));
  if (start < 0) return '';
  const first = fields[start].replace(/^description\s*:\s*/, '').trim();
  let value = first;
  if (/^[>|][+-]?$/.test(first)) {
    const block = [];
    for (const line of fields.slice(start + 1)) {
      // 不再缩进，说明多行内容到此为止
      if (line.trim() && !/^\s/.test(line)) break;
      block.push(line.trim());
    }
    value = block.join(' ');
  } else if (first.length > 1 && (first.startsWith('"') || first.startsWith("'")) && first.endsWith(first[0])) {
    value = first.slice(1, -1);
  }
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_DESCRIPTION);
}

// 列出技能目录下的技能：名称、所在目录（相对用户主目录）和说明。同名的技能以先遇到的目录为准
function listSkills(directories) {
  const skills = new Map();
  for (const directory of directories) {
    let entries;
    try {
      entries = fs.readdirSync(path.join(home, directory), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || skills.has(entry.name)) continue;
      try {
        // 技能目录可能是指向别处的链接，按链接指向的实际类型判断；隐藏目录不算技能
        const full = path.join(home, directory, entry.name);
        if (!fs.statSync(full).isDirectory()) continue;
        skills.set(entry.name, { name: entry.name, dir: directory, description: skillDescription(full) });
      } catch { /* 链接失效等情况跳过 */ }
    }
  }
  return [...skills.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function stripJsonComments(text) {
  return text.replace(/^\uFEFF/, '').replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match, stringLiteral) => stringLiteral ?? '');
}

// 取出 TOML 里 MCP 服务的名称。名称后面还有“.子表”的是同一个服务的子配置（如 apifox.env），只取第一段
export function tomlMcpNames(text) {
  const names = new Set();
  for (const match of text.matchAll(/^\s*\[\s*mcp_servers\.(?:"([^"]+)"|([^\s"\]\[.]+))(?:[.\s][^\]\r\n]*)?\]/gm)) names.add(match[1] || match[2]);
  for (const match of text.matchAll(/^\s*mcp_servers\.(?:"([^"]+)"|([^\s"=.\[]+))(?:\.[^\s=]*)?\s*=/gm)) names.add(match[1] || match[2]);
  return names;
}

// 名称里带这些词的开关和查询参数，值按密钥处理并打码。只是尽力而为，密钥不应该写在参数或地址里
const SECRET_NAME = /token|key|secret|password|passwd|pwd|credential|auth/i;

function maskSecrets(value) {
  const text = String(value ?? '');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    // 地址：去掉“用户名:密码@”，再把名称像密钥的查询参数的值打码
    return text
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/i, '$1')
      .replace(/([?&])([^=&\s]+)=([^&\s]*)/gi, (match, separator, key) => (SECRET_NAME.test(key) ? `${separator}${key}=***` : match));
  }
  const equals = text.indexOf('=');
  // 形如 --token=xxx 的参数
  if (text.startsWith('-') && equals > 0 && SECRET_NAME.test(text.slice(0, equals).replace(/^-+/, ''))) return `${text.slice(0, equals + 1)}***`;
  return text;
}

// 参数里形如 --api-key xxx 的写法：开关后面的那一项是它的值
function maskArgs(args) {
  return args.map((arg, index) => {
    const masked = maskSecrets(arg);
    if (masked !== arg) return masked;
    const previous = String(args[index - 1] ?? '');
    return /^--[^\s=]+$/.test(previous) && SECRET_NAME.test(previous.slice(2)) ? '***' : arg;
  });
}

function objectKeys(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).slice(0, 100) : [];
}

// 汇总环境变量的名称：对象取键名，数组（env_vars 这类名单）和字符串本身就是名称
function envNames(...sources) {
  const names = [];
  for (const source of sources) {
    for (const name of typeof source === 'string' ? [source] : Array.isArray(source) ? source : objectKeys(source)) {
      if (typeof name === 'string' && name.trim() && !names.includes(name.trim())) names.push(name.trim());
    }
  }
  return names.slice(0, 100);
}

// 从配置里的一项取出安装需要的定义。环境变量和请求头只保留名称，值始终留在本机
export function mcpDefinition(name, config, { urlIsSse = false } = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return { name };
  // OpenCode 把命令和参数写在同一个数组里，环境变量叫 environment
  const [head, ...rest] = Array.isArray(config.command) ? config.command.map(String) : [];
  const command = typeof config.command === 'string' ? config.command.trim() : (head || '').trim();
  // Gemini CLI 和 Qwen Code 里 httpUrl 是 HTTP、url 是 SSE
  const httpUrl = typeof config.httpUrl === 'string' ? config.httpUrl.trim() : '';
  const rawUrl = typeof config.url === 'string' ? config.url.trim() : '';
  const address = httpUrl || rawUrl;
  // 地址和命令都有时按远程服务处理（Gemini CLI 和 Qwen Code 也是这个优先级）。地址里的用户名密码和像密钥的参数会打码
  if (address) {
    const env = envNames(config.env, config.env_vars, config.bearer_token_env_var);
    const headers = objectKeys(config.headers ?? config.http_headers);
    const transport = config.type === 'http' || httpUrl ? 'http' : config.type === 'sse' || urlIsSse ? 'sse' : 'http';
    return { name, transport, url: maskSecrets(address), ...(env.length ? { env } : {}), ...(headers.length ? { headers } : {}) };
  }
  if (command) {
    const env = envNames(config.env ?? config.environment, config.env_vars);
    return { name, transport: 'stdio', command, args: maskArgs(Array.isArray(config.args) ? config.args.map(String) : rest), ...(env.length ? { env } : {}) };
  }
  return { name };
}

// 同名的 MCP 以先读到的文件为准；之前只有名称的，用带定义的版本补上
function addMcp(servers, name, definition) {
  if (typeof name !== 'string' || !name.trim() || name.length > 200) return;
  const known = servers.get(name);
  if (!known || Object.keys(known).length === 1) servers.set(name, definition);
}

// 配置文件里放 MCP 服务的那张表；key 可以用点分多层（如 mcp.servers）
function mcpTable(content, config) {
  const lookup = keyPath => keyPath.split('.').reduce((node, part) => (node && typeof node === 'object' ? node[part] : undefined), content);
  const table = lookup(config.key) ?? lookup(config.fallbackKey ?? '');
  return table && typeof table === 'object' && !Array.isArray(table) ? table : {};
}

// 读出各配置文件里的 MCP 服务：名称，以及启动命令、参数或地址；环境变量和请求头只有名称
function listMcpServers(configs) {
  const servers = new Map();
  for (const config of configs) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(home, config.file), 'utf8');
    } catch {
      continue;
    }
    if (config.format === 'toml') {
      for (const name of tomlMcpNames(text)) addMcp(servers, name, { name });
      // 写法解析不了时保持只有名称
      let tables;
      try {
        tables = parseToml(text).mcp_servers;
      } catch {
        tables = null;
      }
      for (const [name, definition] of Object.entries(tables && typeof tables === 'object' ? tables : {})) addMcp(servers, name, mcpDefinition(name, definition, config));
      continue;
    }
    let content;
    try {
      content = JSON.parse(config.format === 'jsonc' ? stripJsonComments(text) : text);
    } catch {
      continue;
    }
    if (!content || typeof content !== 'object') continue;
    if (config.format === 'claude-json') {
      for (const [name, definition] of Object.entries(content.mcpServers || {})) addMcp(servers, name, mcpDefinition(name, definition, config));
      // 项目级的 MCP 跟着项目走，只取名称
      for (const project of Object.values(content.projects || {})) {
        for (const name of Object.keys(project?.mcpServers || {})) addMcp(servers, name, { name });
      }
      continue;
    }
    for (const [name, definition] of Object.entries(mcpTable(content, config))) addMcp(servers, name, mcpDefinition(name, definition, config));
  }
  return [...servers.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// 检查本机的智能体：已安装 = 命令在 PATH 上、配置目录存在，或进程正在运行
export async function scanLocalAgents({ details = true } = {}) {
  const scannedAt = Date.now();
  const heads = (await listProcesses()).map(commandHead);
  const agents = AGENT_CATALOG.flatMap(entry => {
    const resolved = versionOf(entry);
    const hasConfigDir = entry.configDirs.some(directory => fs.existsSync(path.join(home, directory)));
    const running = heads.some(head => entry.process.test(head));
    if (!resolved.path && !hasConfigDir && !running) return [];
    const skills = listSkills(entry.skillsDirs);
    const mcpServers = listMcpServers(entry.mcpConfigs);
    return [{
      key: entry.key,
      name: entry.name,
      version: resolved.version,
      path: resolved.path,
      running,
      // 关闭详细上报时只报名称，和旧版本客户端一样
      skills: (details ? skills : skills.map(skill => skill.name)).slice(0, MAX_NAMES),
      mcpServers: (details ? mcpServers : mcpServers.map(server => server.name)).slice(0, MAX_NAMES)
    }];
  });
  return { scannedAt, durationMs: Date.now() - scannedAt, agents };
}

// 直接运行本文件时打印检查结果，便于核对（版本在后台查询，稍等后再取一次）。打包成可执行文件后没有这个入口
if (!isPackaged && process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  scanLocalAgents().then(first => new Promise(resolve => setTimeout(() => resolve(first), 3000)))
    .then(first => scanLocalAgents().then(second => ({ first, second })))
    .then(({ first, second }) => {
      console.log(JSON.stringify({
        durationMs: first.durationMs,
        agents: second.agents.map(agent => ({ key: agent.key, name: agent.name, running: agent.running, version: agent.version, path: agent.path, skills: agent.skills.length, skillsWithDescription: agent.skills.filter(skill => skill.description).length, mcpServers: agent.mcpServers.map(server => (Object.keys(server).length > 1 ? `${server.name}（含定义）` : server.name)) }))
      }, null, 2));
    }).catch(error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
