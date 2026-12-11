import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { baseDir, embeddedPage, isHosted, isPackaged } from './runtime.js';
import { createRunHistory, isLocalUiRequest, localPageUrl, openBrowser } from './ui.js';
import { createChatStore } from './chat.js';
import { scanLocalAgents } from './localAgents.js';
import { createSkillUploader } from './resourceUpload.js';
import { EXEC_PERMISSIONS, buildPrompt, execProblem, runAgent, supportsExec } from './taskRunner.js';

// 配置和状态文件：用源码运行时在 client 目录下，打包成可执行文件后在它旁边
const envPath = path.join(baseDir, '.env');
const envFileExists = fs.existsSync(envPath);
if (envFileExists) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (!(key in process.env)) process.env[key] = value;
  }
}

const agentIdPath = path.join(baseDir, '.agent-id');
const runningTaskPath = path.join(baseDir, '.running-task');
const historyPath = path.join(baseDir, '.run-history');
const agentReportPath = path.join(baseDir, '.agents-report.json');
const history = createRunHistory(historyPath);
const hostname = os.hostname();
const apiToken = process.env.API_TOKEN || '';
// 打包时把打包机器（通常就是主服务所在机器）的局域网 IP 作为常量写进了程序：远端装包后不用改地址就能连上。
// 用源码运行时没有这个值（typeof 未声明的标识符安全），退回 127.0.0.1——那是客户端和主服务同机的开发场景
const buildLiteflowHost = typeof __BUILD_LITEFLOW_HOST__ !== 'undefined' ? __BUILD_LITEFLOW_HOST__ : '';
const liteflowUrl = (process.env.LITEFLOW_URL || `http://${buildLiteflowHost || '127.0.0.1'}:3999`).replace(/\/$/, '');
try {
  const liteflowUrlObject = new URL(liteflowUrl);
  if (!['http:', 'https:'].includes(liteflowUrlObject.protocol)) throw new Error('协议必须为 http 或 https');
  if (liteflowUrlObject.hostname === '127.0.0.1' || liteflowUrlObject.hostname === 'localhost') {
    console.warn('[LiteFlow Client] LITEFLOW_URL 使用本机回环地址，另一台设备无法访问；请改为主服务设备的局域网 IP 或域名。');
  }
} catch (error) {
  console.error(`[LiteFlow Client] LITEFLOW_URL 配置无效：${error instanceof Error ? error.message : String(error)}`);
}

const host = process.env.CLIENT_HOST || '0.0.0.0';
const advertiseHost = process.env.CLIENT_ADVERTISE_HOST || getPrimaryLanAddress();
const port = Number(process.env.CLIENT_PORT || 4001);
const pollIntervalMs = Number(process.env.POLL_INTERVAL_MS || 5000);
const scanIntervalMs = Number(process.env.SCAN_INTERVAL_MS || 15000);
const reportLocalAgentsEnabled = !['0', 'false', 'off', 'no'].includes((process.env.REPORT_LOCAL_AGENTS || '').trim().toLowerCase());
// 关闭后技能和 MCP 只报名称，也不上传技能文件
const reportDetails = !['0', 'false', 'off', 'no'].includes((process.env.REPORT_CAPABILITY_DETAILS || '').trim().toLowerCase());
// 不想上报的智能体：填名称或标识（逗号分隔，如 Codex,Claude Code），匹配时忽略大小写。不上报的记录在主服务上会被置为离线，本机照常能检查到它
const reportExcluded = (process.env.REPORT_AGENTS_EXCLUDE || '')
  .split(/[,，;；]/)
  .map(entry => entry.trim().toLowerCase())
  .filter(Boolean);
// 页面上关掉的智能体记在 .agents-report.json 里，开关即时生效，不用重启
const envExcludedAgent = agent => reportExcluded.includes(agent.key.toLowerCase()) || reportExcluded.includes(agent.name.toLowerCase());
let uiReportOff = loadUiReportOff();
function loadUiReportOff() {
  try {
    const saved = JSON.parse(fs.readFileSync(agentReportPath, 'utf8'));
    return new Set(Array.isArray(saved?.off) ? saved.off.filter(entry => typeof entry === 'string' && entry) : []);
  } catch { /* 还没有开关记录，或者文件损坏：从空白开始 */ }
  return new Set();
}
function persistUiReportOff() {
  try {
    fs.writeFileSync(agentReportPath, JSON.stringify({ off: [...uiReportOff].sort() }, null, 2));
  } catch (error) {
    console.warn(`[LiteFlow Client] 上报开关没有写入 ${agentReportPath}：${error instanceof Error ? error.message : String(error)}`);
  }
}
const reportExcludedAgent = agent => envExcludedAgent(agent) || uiReportOff.has(agent.key);
const execEnabled = ['1', 'true', 'on', 'yes'].includes((process.env.EXEC_ENABLED || '').trim().toLowerCase());
const execPermission = EXEC_PERMISSIONS.includes(process.env.EXEC_PERMISSION) ? process.env.EXEC_PERMISSION : 'workspace';
const execAgent = process.env.EXEC_AGENT || 'codex';
const execTimeoutMs = Number(process.env.EXEC_TIMEOUT_MS) > 0 ? Number(process.env.EXEC_TIMEOUT_MS) : 30 * 60 * 1000;
const execCheckIntervalMs = 60000;
// 可执行文件双击运行时自动打开本机页面；用源码运行时不打开，设为 1 也打开
// 桌面外壳自己显示页面，用不着打开浏览器
const openBrowserOnStart = !isHosted && (process.env.OPEN_BROWSER === '1' || (isPackaged && !['0', 'false', 'off', 'no'].includes((process.env.OPEN_BROWSER || '').trim().toLowerCase())));
// 执行记录里每条结论最多留这么多字，完整的在主服务页面上
const HISTORY_SUMMARY_CHARS = 3000;
const startedAt = new Date().toISOString();
let agentId = loadAgentId();
let lastSyncAt = null;
let lastError = '';
let lastErrorStatus = 0;
let localAgents = [];
let localScan = null;
let loopRunning = false;
let running = null;          // 正在执行或正在上报结果的任务
let pendingFinish = null;    // 没有上报成功的结果，下一轮继续
let recoveryPending = true;  // 启动时检查一次上次有没有被中断的执行
let execReady = false;
let execProblemState = null;  // 当前不能执行任务的原因；没有开启执行时也写在这里。null 表示还没检查过
let defaultAgentProblem = '';
let lastExecCheckAt = 0;

function getPrimaryLanAddress() {
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const address of interfaces || []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return '127.0.0.1';
}

function loadAgentId() {
  if (process.env.AGENT_ID) return process.env.AGENT_ID;
  try {
    return fs.readFileSync(agentIdPath, 'utf8').trim();
  } catch {
    return '';
  }
}

function saveAgentId(value) {
  agentId = value;
  if (process.env.AGENT_ID) return;
  try {
    if (value) fs.writeFileSync(agentIdPath, value);
    else fs.rmSync(agentIdPath, { force: true });
  } catch (error) {
    console.warn(`[LiteFlow Client] 无法写入 ${agentIdPath}，智能体 ID 仅保留在内存中：${error instanceof Error ? error.message : String(error)}`);
  }
}

function isAgentMissing(error) {
  return error.status === 404 && error.message === 'Agent not found';
}

function runtimeMetadata() {
  return {
    platform: process.platform,
    arch: process.arch,
    hostname,
    nodeVersion: process.version,
    startedAt,
    // 指派给本工作节点的任务会用默认智能体执行
    canExecute: execReady && !defaultAgentProblem
  };
}

function agentConfig() {
  return {
    name: process.env.AGENT_NAME || `LiteFlow ${hostname}`,
    description: process.env.AGENT_DESCRIPTION || `Node agent on ${hostname}`,
    roleId: process.env.AGENT_ROLE_ID || undefined,
    healthUrl: `http://${advertiseHost}:${port}/health`,
    probeMethod: 'GET',
    probeTimeoutMs: 5000,
    expectedStatus: 200,
    metadata: runtimeMetadata(),
    skills: [],
    mcpServers: []
  };
}

// 执行目录会进入命令行，所以不能带双引号或 % 号。也不能是用户主目录或磁盘根目录：
// 那样智能体能改到的范围太大，而且联调时 Codex 的沙箱直接拒绝在主目录写入，任务做不成
function resolveExecWorkdir() {
  const configured = (process.env.EXEC_WORKDIR || '').trim();
  if (!configured) return { problem: '没有设置 EXEC_WORKDIR' };
  const dir = path.resolve(configured);
  if (/["%]/.test(dir)) return { problem: 'EXEC_WORKDIR 里不能包含双引号或 % 号' };
  try {
    if (!fs.statSync(dir).isDirectory()) return { problem: `EXEC_WORKDIR 不是目录：${dir}` };
  } catch {
    return { problem: `EXEC_WORKDIR 不存在：${dir}` };
  }
  const normalize = value => (process.platform === 'win32' ? value.toLowerCase() : value);
  if ([path.parse(dir).root, path.resolve(os.homedir())].some(value => normalize(value) === normalize(dir))) {
    return { problem: 'EXEC_WORKDIR 不能是用户主目录或磁盘根目录，请换一个专门用来执行任务的目录' };
  }
  return { dir };
}

const execWorkdirState = resolveExecWorkdir();
const execWorkdir = execWorkdirState.dir || '';
// 和本机 Codex 的对话：会话存在 exe 旁的 .chats.json，工作目录和沙箱沿用任务执行的那套配置
const chatStore = createChatStore({ file: path.join(baseDir, '.chats.json'), workdir: execWorkdir, permission: execPermission, timeoutMs: execTimeoutMs });
// 每个任务的完整执行过程存在本机的 execution-logs\<任务id>.log；主服务只收摘要
const execLogsDir = path.join(baseDir, 'execution-logs');
function taskLogPath(taskId) {
  return path.join(execLogsDir, `${taskId}.log`);
}
function writeTaskLogHeader(logPath, task, agentKey, startedAt, mcpGate) {
  try {
    fs.mkdirSync(execLogsDir, { recursive: true });
    const stage = task.payload?.stage ? `（阶段 ${task.payload.stage}）` : '';
    fs.appendFileSync(logPath, `\n==== ${startedAt} · ${task.title}${stage} · ${agentKey} ====\n【MCP 权限】${mcpGateLabel(mcpGate) || '无需询问'}\n【任务说明】\n${buildPrompt(task)}\n【输出】\n`);
  } catch (error) {
    console.warn(`[LiteFlow Client] 执行日志写不了 ${logPath}：${error instanceof Error ? error.message : String(error)}`);
  }
}

// 人工接入会话的任务上下文：第一条消息发给 Codex 时自动附带，让它知道在聊哪条任务
function buildChatContext({ title = '', description = '', stage = '', statusLabel = '' } = {}) {
  const lines = ['【人工接入】使用者正在客户端页面上接手这条任务，需要你协助处理。', '', '【任务标题】', title || '（未提供）', '', '【任务描述】', description || '（无）'];
  if (stage) lines.push('', '【需求阶段】', stage);
  if (statusLabel) lines.push('', '【当前状态】', statusLabel);
  lines.push('', '【工作目录】', execWorkdir || '（未配置）');
  return lines.join('\n');
}

// ---------- MCP 权限 ----------
// 智能体配置了 MCP 服务时，任务执行前问一次使用者（外壳弹窗）：
// 允许=照常执行；拒绝=用剔除了 MCP 的临时 CODEX_HOME 启动 Codex，任务照常跑但拿不到 MCP 服务。
// 决定按智能体记在 .mcp-permissions.json；“始终”的选择不再重复询问
const mcpPermissionPath = path.join(baseDir, '.mcp-permissions.json');
let mcpPermissions = (() => {
  try {
    const saved = JSON.parse(fs.readFileSync(mcpPermissionPath, 'utf8'));
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
})();

function persistMcpPermissions() {
  try {
    fs.writeFileSync(mcpPermissionPath, JSON.stringify(mcpPermissions, null, 2));
  } catch (error) {
    console.warn(`[LiteFlow Client] MCP 权限没有写入 ${mcpPermissionPath}：${error instanceof Error ? error.message : String(error)}`);
  }
}

let pendingPermission = null;
// 向外壳请求一次 MCP 权限决定；2 分钟没人应答按拒绝处理，任务不至于一直卡着
function askShellPermission(request) {
  return new Promise(resolve => {
    pendingPermission = resolve;
    process.stdout.write(`LITEFLOW_UI_ASK=${JSON.stringify(request)}\n`);
    setTimeout(() => {
      if (pendingPermission === resolve) {
        pendingPermission = null;
        resolve('deny');
      }
    }, 120000).unref();
  });
}

async function gateMcpPermission(agentKey, task) {
  const agent = localAgents.find(item => item.key === agentKey);
  const servers = (agent?.mcpServers || []).filter(server => server?.name);
  if (!servers.length) return { allowed: true, source: '没有配置 MCP 服务' };
  const stored = mcpPermissions[agentKey];
  if (stored === 'allow') return { allowed: true, source: '始终允许' };
  if (stored === 'deny') return { allowed: false, source: '始终拒绝' };
  let answer = 'allow';
  if (isHosted) {
    answer = await askShellPermission({
      taskId: task.id,
      title: task.title,
      agent: agent.name,
      servers: servers.map(server => [server.name, server.command, server.url].filter(Boolean).join(' · '))
    });
  } else {
    console.warn(`[LiteFlow Client] 任务「${task.title}」将允许 ${agent.name} 调用 ${servers.length} 个 MCP 服务（源码运行无法弹窗询问；桌面版支持）`);
  }
  const labels = { allow: '允许', 'allow-always': '始终允许', deny: '拒绝', 'deny-always': '始终拒绝' };
  const allowed = answer === 'allow' || answer === 'allow-always';
  if (answer === 'allow-always' || answer === 'deny-always') {
    mcpPermissions[agentKey] = answer === 'allow-always' ? 'allow' : 'deny';
    persistMcpPermissions();
  }
  console.log(`[LiteFlow Client] MCP 权限：${labels[answer] || answer}（${servers.length} 个 MCP 服务）`);
  return { allowed, source: labels[answer] || answer };
}

// 拒绝 MCP 时，把智能体自己的 CODEX_HOME 整个复制一份并剥掉 mcp_servers 配置，任务照常执行但拿不到 MCP 服务。
// 整个目录都复制（登录凭证、技能、沙箱状态等一样不少——Codex 的沙箱初始化需要它们），
// 只跳过会话和历史这类运行痕迹（sessions、archived_sessions、*.sqlite 及其 -wal/-shm）——那是大头，也和单次运行无关
const MCP_HOME_SKIP = new Set(['sessions', 'archived_sessions', 'history.jsonl', 'log']);

function copyCodexHome(source, target) {
  fs.mkdirSync(target, { recursive: true });
  let total = 0;
  const walk = (from, to) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const name = entry.name;
      if (MCP_HOME_SKIP.has(name)) continue;
      const fromPath = path.join(from, name);
      const toPath = path.join(to, name);
      if (entry.isDirectory()) {
        fs.mkdirSync(toPath, { recursive: true });
        walk(fromPath, toPath);
      } else if (entry.isFile() && !/\.(log|wal)$/.test(name)) {
        total += entry.size;
        fs.copyFileSync(fromPath, toPath);
      }
    }
  };
  walk(source, target);
  return total;
}

async function prepareDeniedCodexHome(agentKey) {
  const source = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const target = path.join(os.tmpdir(), `liteflow-no-mcp-${agentKey}`);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  const copied = copyCodexHome(source, target);
  const configPath = path.join(target, 'config.toml');
  if (fs.existsSync(configPath)) {
    const kept = [];
    let skipping = false;
    for (const line of fs.readFileSync(configPath, 'utf8').split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) {
        skipping = /^\s*\[\s*mcp_servers/.test(line);
        if (!skipping) kept.push(line);
        continue;
      }
      if (!skipping && /^\s*mcp_servers\./.test(line)) continue;
      if (!skipping) kept.push(line);
    }
    fs.writeFileSync(configPath, kept.join('\n'));
  }
  console.log(`[LiteFlow Client] 已为本次运行复制不含 MCP 的临时配置目录（${Math.round(copied / 1024 / 1024)} MB）：${target}`);
  return target;
}

function mcpGateLabel(mcpGate) {
  if (!mcpGate) return '';
  return `${mcpGate.allowed ? '允许' : '拒绝'}（${mcpGate.source}）`;
}

async function request(method, path, body, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(`${liteflowUrl}${path}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(apiToken ? { Authorization: `Bearer ${apiToken}` } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!response.ok) {
    const error = new Error(data && typeof data === 'object' ? data.error || `HTTP ${response.status}` : `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

// 请求主服务出错时的说明：连不上时给出排查方向
function describeError(error) {
  const detail = error instanceof Error ? error.message : String(error);
  return detail === 'fetch failed'
    ? `无法连接 LiteFlow 主服务 ${liteflowUrl}：请检查地址、网络可达性、主服务监听地址和防火墙`
    : detail;
}

async function registerAgent() {
  if (!agentId) {
    const agent = await request('POST', '/api/agents', { ...agentConfig(), status: 'online', isActive: true });
    saveAgentId(agent.id);
    return;
  }
  try {
    // 已登记过：只同步配置，运行状态交给心跳上报
    await request('PATCH', `/api/agents/${encodeURIComponent(agentId)}`, agentConfig());
  } catch (error) {
    if (!isAgentMissing(error)) throw error;
    saveAgentId('');
    await registerAgent();
  }
}

async function heartbeat() {
  if (!agentId) return;
  try {
    await request('POST', `/api/agents/${encodeURIComponent(agentId)}/heartbeat`, { status: running?.phase === 'executing' ? 'busy' : 'online', metadata: runtimeMetadata() });
  } catch (error) {
    // 智能体已在服务端被删除：清掉本地 ID，下一轮重新注册
    if (!isAgentMissing(error)) throw error;
    saveAgentId('');
    return;
  }
  lastSyncAt = new Date().toISOString();
}

// 把技能文件传给主服务：文件可能比较大，给一分钟；失败时返回原因
async function sendSkillUpload(path, body) {
  try {
    await request('POST', path, body, 60000);
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
const skillUploader = createSkillUploader({ hostname, send: sendSkillUpload, log: message => console.log(`[LiteFlow Client] ${message}`) });
let uploadAllowed = null;
let uploadDeniedLoggedAt = 0;

// 上传技能文件等于把本机文件传给主服务，和执行任务一样要求主服务开启了访问令牌；没有开启时每分钟只提示一次
async function handleResourceUploads(uploads) {
  if (!Array.isArray(uploads) || !uploads.length || !reportDetails || !apiToken) return;
  if (uploadAllowed !== true) uploadAllowed = await serverRequiresToken();
  if (!uploadAllowed) {
    if (Date.now() - uploadDeniedLoggedAt >= 60000) {
      uploadDeniedLoggedAt = Date.now();
      console.warn('[LiteFlow Client] 主服务没有设置 API_TOKEN，为安全起见不上传技能文件');
    }
    return;
  }
  await skillUploader.handle(uploads);
}

// 检查本机的智能体并主动上报；进程扫描有耗时，两次扫描之间复用上一次的结果
async function reportLocalAgents() {
  if (!reportLocalAgentsEnabled) return;
  if (!localScan || Date.now() - localScan.scannedAt >= scanIntervalMs) {
    const firstScan = !localScan;
    localScan = await scanLocalAgents({ details: reportDetails });
    localAgents = localScan.agents;
    if (firstScan) {
      const summary = localAgents.map(agent => `${agent.name}（${agent.running ? '运行中' : '未运行'}）`).join('、');
      console.log(`[LiteFlow Client] 本地智能体：${summary || '未发现'}`);
      const skipped = localAgents.filter(reportExcludedAgent).map(agent => agent.name);
      if (skipped.length) console.log(`[LiteFlow Client] 按配置不上报：${skipped.join('、')}（REPORT_AGENTS_EXCLUDE）`);
    }
  }
  // 只有本机会让它执行任务的智能体才标记为可执行，页面上据此提示；按要求不上报的不进上报的名单
  const reported = localAgents.filter(agent => !reportExcludedAgent(agent)).map(agent => ({ ...agent, executable: execReady && supportsExec(agent.key) && Boolean(agent.path) }));
  const result = await request('POST', '/api/agents/report', { node: { hostname, platform: process.platform }, agents: reported });
  // 主服务可以在上报的响应里请这台机器上传已上架技能的文件
  await handleResourceUploads(result?.uploads);
}

// 执行任务等于让主服务遥控本机，所以要求主服务开启访问令牌：用一个错误的令牌请求一次，被拒绝才说明开启了
async function serverRequiresToken() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`${liteflowUrl}/api/agents`, { headers: { Authorization: 'Bearer liteflow-execution-check' }, signal: controller.signal });
    return response.status === 401;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

// 判断本机当前能不能执行任务；原因变化时写一条日志
async function refreshExecState() {
  lastExecCheckAt = Date.now();
  let problem = '没有开启执行（EXEC_ENABLED=1 开启）';
  if (execEnabled) {
    defaultAgentProblem = execProblem(execAgent);
    problem = execWorkdirState.problem || (await serverRequiresToken() ? '' : '主服务没有设置 API_TOKEN，为安全起见不执行任务');
  }
  execReady = !problem;
  if (problem === execProblemState) return;
  execProblemState = problem;
  if (problem) {
    (execEnabled ? console.warn : console.log).call(console, `[LiteFlow Client] 不执行任务：${problem}`);
  } else {
    console.log(`[LiteFlow Client] 已开启任务执行：目录 ${execWorkdir}，权限 ${execPermission}，默认智能体 ${execAgent}${defaultAgentProblem ? `（默认智能体不可用：${defaultAgentProblem}）` : ''}`);
  }
}

// 上次执行被中断（进程被强制结束、断电等）：任务已经没人执行，标记为失败。
// 只在启动后的第一轮处理一次，否则会把本进程正在执行的任务误判成中断
async function recoverInterruptedTask() {
  if (!recoveryPending) return;
  recoveryPending = false;
  if (!fs.existsSync(runningTaskPath)) return;
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(runningTaskPath, 'utf8')); } catch { /* 文件损坏也按中断处理 */ }
  try {
    await request('POST', `/api/tasks/${encodeURIComponent(saved.taskId)}/finish`, {
      status: 'failed',
      result: { status: 'failed', executor: saved.agentKey || '', hostname, startedAt: saved.startedAt || '', reason: 'interrupted', error: '客户端重启，任务执行被中断' }
    });
    console.warn(`[LiteFlow Client] 上次执行被中断，已把任务标记为失败：${saved.taskId}`);
  } catch (error) {
    // 任务已被挂起、改派或删除时主服务会拒绝，这是正常的；连不上主服务时留到下一轮再试
    if (error.status !== 404 && error.status !== 409) recoveryPending = true;
  }
  if (recoveryPending) return;
  fs.rmSync(runningTaskPath, { force: true });
}

// 执行期间盯着任务：被挂起、改派或删除时中止执行
async function watchRunningTask() {
  let task;
  try {
    task = await request('GET', `/api/tasks/${encodeURIComponent(running.taskId)}`);
  } catch (error) {
    // 网络问题不动任务，下一轮再看
    if (error.status !== 404) return;
    task = null;
  }
  if (task && task.status === 'running' && task.assigneeAgentId === running.agentId) return;
  running.note = '任务已被挂起或改派，执行已中止';
  console.warn(`[LiteFlow Client] ${running.note}`);
  running.controller.abort();
}

// 向主服务上报结果。网络不通时先记下来，下一轮重试；任务已被挂起或改派时主服务不接受状态，只把结果留下
async function finishTask(taskId, body) {
  try {
    await request('POST', `/api/tasks/${encodeURIComponent(taskId)}/finish`, body);
  } catch (error) {
    if (error.status === 409) {
      await request('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { result: body.result }).catch(() => {});
    } else if (error.status !== 404) {
      pendingFinish = { taskId, body };
      running = null;
      throw error;
    }
  }
  pendingFinish = null;
  running = null;
  fs.rmSync(runningTaskPath, { force: true });
}

async function reportOutcome(task, agentKey, outcome, mcpGate = null) {
  const current = running;
  current.phase = 'reporting';
  // 主服务只收摘要：完整的输出留在本机的 execution-logs\<任务id>.log 里
  const { output, outputChars, truncated, ...reported } = outcome;
  const result = { ...reported, mcp: mcpGateLabel(mcpGate), hostname, workdir: execWorkdir, permission: execPermission };
  // 被页面挂起或改派而中止：状态以页面为准，只补一条说明
  if (outcome.reason === 'aborted' && current.abortReason !== 'shutdown') {
    result.status = 'aborted';
    result.note = current.note;
    try {
      await request('PATCH', `/api/tasks/${encodeURIComponent(task.id)}`, { result });
    } catch (error) {
      console.warn(`[LiteFlow Client] 中止说明没有写入主服务：${error instanceof Error ? error.message : String(error)}`);
    }
    running = null;
    fs.rmSync(runningTaskPath, { force: true });
    recordRun(task, agentKey, outcome, 'aborted', current.note);
    return;
  }
  // 智能体在回复第一行报告了“未完成”时，即使它正常退出也按失败处理
  const incomplete = outcome.reported === '未完成';
  const completed = outcome.reason === 'exit' && outcome.exitCode === 0 && !incomplete;
  result.status = completed ? 'completed' : 'failed';
  result.incomplete = incomplete;
  if (current.abortReason === 'shutdown') {
    result.reason = 'interrupted';
    result.error = '客户端退出，任务执行被中断';
  }
  const detail = result.error || (incomplete ? '智能体报告任务未完成' : `退出码 ${outcome.exitCode}${outcome.reason === 'timeout' ? '，已超时' : ''}`);
  const log = console[completed ? 'log' : 'warn'];
  log.call(console, `[LiteFlow Client] 任务${completed ? '完成' : '失败'}：${task.title}（${completed ? `用时 ${Math.round(outcome.durationMs / 1000)} 秒` : detail}）`);
  recordRun(task, agentKey, outcome, result.status, result.error);
  // Codex 的会话 id 和这条任务关联起来：任务详情页可以接着那个会话继续聊
  if (outcome.threadId && outcome.summary) chatStore.linkTask(task.id, outcome.threadId, task.title, outcome.summary);
  await finishTask(task.id, { status: result.status, result });
}

// 这台机器的执行记录里留一笔，页面上“最近执行”用
function recordRun(task, agentKey, outcome, status, problem) {
  history.record({
    id: task.id,
    title: task.title,
    stage: String(task.payload?.stage || ''),
    agentKey,
    executorName: outcome.executorName,
    status,
    reason: outcome.reason,
    incomplete: outcome.reported === '未完成',
    startedAt: outcome.startedAt,
    finishedAt: outcome.finishedAt,
    durationMs: outcome.durationMs,
    problem: String(problem || ''),
    summary: String(outcome.summary || '').slice(0, HISTORY_SUMMARY_CHARS)
  });
}

function startTask(task, agentKey) {
  const controller = new AbortController();
  const startedAt = new Date().toISOString();
  running = { taskId: task.id, title: task.title, stage: String(task.payload?.stage || ''), agentKey, agentId: task.assigneeAgentId, phase: 'executing', controller, startedAt };
  // 记下正在执行的任务，进程被强制结束后下次启动据此把任务标记为失败
  fs.writeFileSync(runningTaskPath, JSON.stringify({ taskId: task.id, agentKey, startedAt }));
  console.log(`[LiteFlow Client] 开始执行任务：${task.title}（${agentKey}）`);
  // 先同步占住 running（弹窗等人期间主循环不能重复领取），再走准备和执行
  running.done = prepareAndRun(task, agentKey, controller, startedAt)
    .catch(error => console.error(`[LiteFlow Client] 任务执行出错：${error instanceof Error ? error.message : String(error)}`));
}

// 弹窗询问 MCP 权限（需要时）→ 写日志头 → 执行 → 上报
async function prepareAndRun(task, agentKey, controller, startedAt) {
  const mcpGate = await gateMcpPermission(agentKey, task);
  const logPath = taskLogPath(task.id);
  writeTaskLogHeader(logPath, task, agentKey, startedAt, mcpGate);
  let prompt = buildPrompt(task);
  let codexHome;
  if (!mcpGate.allowed) {
    codexHome = await prepareDeniedCodexHome(agentKey);
    prompt += '\n【MCP 服务】本次运行禁用了所有 MCP 服务；如果任务需要外部数据而你拿不到，请在结论中如实说明。';
  }
  const outcome = await runAgent({ agentKey, prompt, workdir: execWorkdir, permission: execPermission, timeoutMs: execTimeoutMs, signal: controller.signal, logPath, codexHome });
  return reportOutcome(task, agentKey, outcome, mcpGate);
}

// 一台机器一次只执行一个任务；执行期间主循环照常心跳和上报
async function manageTasks() {
  if (pendingFinish) {
    await finishTask(pendingFinish.taskId, pendingFinish.body);
    return;
  }
  if (running) {
    if (running.phase === 'executing') await watchRunningTask();
    return;
  }
  if (!execReady || !agentId) return;
  const claimed = await request('POST', '/api/tasks/claim', { hostname, agentId });
  if (claimed.task) startTask(claimed.task, claimed.agentKey || execAgent);
}

// ---------- 本机页面 ----------
const pageHtml = isPackaged ? embeddedPage() : fs.readFileSync(path.join(baseDir, 'public', 'index.html'));

// 页面上每条任务要显示的内容。完整的输出和流转记录在详情里（/ui/task/:id）
function taskSummary(task, teamNames = new Map()) {
  const payload = task.payload || {};
  const result = task.result || {};
  const mine = running && running.taskId === task.id;
  // 失败原因以智能体留下的错误为准；结果里什么都没有时只留状态，不编原因
  const problem = task.status === 'failed'
    ? result.error || (result.incomplete ? '智能体报告任务未完成' : result.reason === 'timeout' ? '执行超时' : result.exitCode == null ? '' : `退出码 ${result.exitCode}`)
    : task.status === 'cancelled' && result.status === 'aborted' ? result.note : '';
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    stage: String(payload.stage || ''),
    // 所属团队的名称（团队被删了或没设团队时是空字符串，页面上归到“未分配团队”）
    teamName: teamNames.get(String(payload.teamId || '')) || '',
    assigneeName: task.assignee_name || '',
    createdAt: task.created_at,
    updatedAt: task.updated_at,
    // 本机正在执行的用客户端记下的开始时间；其余用主服务最后一次改动的时间
    startedAt: mine ? running.startedAt : task.status === 'running' ? task.updated_at : result.startedAt || '',
    durationMs: Number(result.durationMs) || 0,
    incomplete: result.incomplete === true,
    summary: String(result.summary || '').slice(0, HISTORY_SUMMARY_CHARS),
    problem: String(problem || '')
  };
}

// 执行中的排最前；待执行的按先后（先派的先执行），其余按最近改动的时间
const TASK_ORDER = { running: 0, assigned: 1, failed: 2, cancelled: 3, pending: 4 };
function sortTasks(tasks) {
  const rank = task => TASK_ORDER[task.status] ?? 9;
  const byTime = (a, b, key, ascending) => (String(a[key]) < String(b[key]) ? -1 : String(a[key]) > String(b[key]) ? 1 : 0) * (ascending ? 1 : -1);
  tasks.sort((a, b) => rank(a) - rank(b) || (a.status === 'assigned' ? byTime(a, b, 'created_at', true) : byTime(a, b, 'updated_at', false)));
  return tasks;
}

// 主服务上属于这台机器的智能体：工作节点自己，加上它上报的本机智能体，和主服务领取任务时的范围一致
function tasksOfThisHost(agents, taskLists) {
  const mine = new Set([agentId, ...agents.filter(agent => agent.metadata?.source === 'report' && agent.metadata.hostname === hostname).map(agent => agent.id)]);
  return sortTasks(taskLists.flat().filter(task => mine.has(task.assigneeAgentId)));
}

async function collectUiState() {
  let failure = lastError ? { message: lastError, status: lastErrorStatus } : null;
  let tasks = [];
  if (agentId) {
    try {
      const [agents, teams, ...taskLists] = await Promise.all([request('GET', '/api/agents'), request('GET', '/api/teams').catch(() => []), ...UI_STATUSES.map(status => request('GET', `/api/tasks?status=${status}`))]);
      // 团队名单用来把任务里的 teamId 翻译成名字；取不到时任务归到“未分配团队”
      const teamNames = new Map((Array.isArray(teams) ? teams : []).map(team => [team.id, team.name]));
      tasks = tasksOfThisHost(agents, taskLists).map(task => taskSummary(task, teamNames));
    } catch (error) {
      failure = { message: describeError(error), status: error.status || 0 };
    }
  }
  return {
    node: { name: agentConfig().name, hostname, agentId, platform: process.platform, arch: process.arch, nodeVersion: process.version, packaged: isPackaged, startedAt },
    server: { url: liteflowUrl, lastSyncAt, error: failure?.message || '', errorStatus: failure?.status || 0 },
    exec: { enabled: execEnabled, ready: execReady, problem: execProblemState, workdir: execWorkdir, permission: execPermission, agentKey: execAgent, agentProblem: defaultAgentProblem, timeoutMs: execTimeoutMs },
    current: running ? { taskId: running.taskId, title: running.title, stage: running.stage, agentKey: running.agentKey, phase: running.phase, startedAt: running.startedAt, note: running.note || '' } : null,
    // 有执行结果还没上报成功，下一轮继续上报
    reporting: Boolean(pendingFinish),
    tasks,
    agents: localAgents.map(agent => ({ key: agent.key, name: agent.name, version: agent.version, path: agent.path, running: agent.running, executable: execReady && supportsExec(agent.key) && Boolean(agent.path), reported: !reportExcludedAgent(agent), configExcluded: envExcludedAgent(agent), skills: agent.skills || [], mcpServers: agent.mcpServers || [] })),
    history: history.list(),
    config: { file: envPath, fileExists: envFileExists, reportsLocalAgents: reportLocalAgentsEnabled, reportExcluded, uiReportOff: [...uiReportOff].sort() }
  };
}

// 页面每几秒取一次状态。同时开着几个页面标签时不重复请求主服务
const UI_STATUSES = ['assigned', 'running', 'failed', 'cancelled', 'pending'];
const UI_CACHE_MS = 3000;
let uiCache = { at: 0, promise: null };
function uiState() {
  if (!uiCache.promise || Date.now() - uiCache.at >= UI_CACHE_MS) {
    uiCache.at = Date.now();
    uiCache.promise = collectUiState();
  }
  return uiCache.promise;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200);
    res.end(JSON.stringify({
      status: 'healthy',
      service: 'liteflow-agent-client',
      platform: process.platform,
      arch: process.arch,
      hostname,
      agentId,
      execEnabled,
      execReady,
      execProblem: execProblemState,
      executing: running ? { taskId: running.taskId, agentKey: running.agentKey, phase: running.phase } : null,
      localAgents: localAgents.map(({ key, name, running: isRunning }) => ({ key, name, running: isRunning })),
      startedAt,
      lastSyncAt,
      lastError
    }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200);
    res.end(JSON.stringify({ agentId, platform: process.platform, hostname, liteflowUrl }));
    return;
  }

  // 页面和它的数据只给本机；局域网里访问时和不存在一样
  if (!isLocalUiRequest(req, host)) return notFound(res);
  try {
    if (req.method === 'GET' && (url.pathname === '/ui' || url.pathname === '/ui/')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(pageHtml);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/ui/state') {
      res.end(JSON.stringify(await uiState()));
      return;
    }
    // 任务的详情：带令牌去问主服务，令牌不出客户端进程
    const detail = req.method === 'GET' && /^\/ui\/task\/[A-Za-z0-9_-]{1,100}$/.exec(url.pathname);
    if (detail) {
      res.end(JSON.stringify(await request('GET', `/api/tasks/${encodeURIComponent(url.pathname.slice('/ui/task/'.length))}`)));
      return;
    }
    // 页面上的上报开关：写了 .agents-report.json，下一次轮询就生效
    const toggle = req.method === 'POST' && /^\/ui\/agents\/([a-z0-9-]{1,40})\/report$/.exec(url.pathname);
    if (toggle) {
      const raw = await new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
      });
      // 请求体是 {"reported": true|false}；解析不了时按关闭处理
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* 空的或不是 JSON */ }
      const wanted = body?.reported === true;
      const key = toggle[1];
      const known = localAgents.some(agent => agent.key === key);
      if (!known) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: `本机没有检查到标识为 ${key} 的智能体` }));
        return;
      }
      const agent = localAgents.find(item => item.key === key);
      if (wanted && envExcludedAgent(agent)) {
        res.writeHead(409);
        res.end(JSON.stringify({ error: '这个智能体在配置文件的 REPORT_AGENTS_EXCLUDE 里排除了，要在页面上开启请先把它从配置文件里去掉' }));
        return;
      }
      if (wanted) uiReportOff.delete(key); else uiReportOff.add(key);
      persistUiReportOff();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, key, reported: wanted }));
      return;
    }
    // 与本机 Codex 的对话：会话列表、按任务找会话、一条会话的内容、新建并发送、往已有会话发消息
    const byTask = req.method === 'GET' && url.pathname === '/ui/chats' && url.searchParams.get('task');
    if (byTask) {
      const found = chatStore.list().find(item => item.taskId === byTask) || null;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ conversation: found }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/ui/chats') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ conversations: chatStore.list(), folders: chatStore.folders() }));
      return;
    }
    // 新建一条空会话（页面上“新对话”，或目录里悬停“＋”）：folderId 指定放进哪个目录
    if (req.method === 'POST' && url.pathname === '/ui/chats') {
      let body = {};
      try { body = JSON.parse(await readBody(req) || '{}'); } catch { /* 空的或不是 JSON */ }
      const id = chatStore.create('', { folderId: String(body?.folderId || '') });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, id }));
      return;
    }
    // 会话目录：新建、删除（删除目录时里面的会话挪回根目录，不删会话）
    if (req.method === 'POST' && url.pathname === '/ui/chats/folders') {
      let body = {};
      try { body = JSON.parse(await readBody(req) || '{}'); } catch { /* 空的或不是 JSON */ }
      try {
        const folder = chatStore.createFolder(String(body?.name || ''));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, folder }));
      } catch (error) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    const chatFolderDelete = req.method === 'DELETE' && /^\/ui\/chats\/folders\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
    if (chatFolderDelete) {
      try {
        chatStore.removeFolder(chatFolderDelete[1]);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (error) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    const chatDelete = req.method === 'DELETE' && /^\/ui\/chats\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
    if (chatDelete) {
      try {
        chatStore.removeChat(chatDelete[1]);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (error) {
        res.writeHead(409);
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    const chatDetail = req.method === 'GET' && /^\/ui\/chats\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
    if (chatDetail) {
      const conversation = chatStore.detail(chatDetail[1]);
      if (!conversation) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: '会话不存在' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ conversation }));
      return;
    }
    const sendChat = req.method === 'POST' && /^\/ui\/chats(?:\/([A-Za-z0-9_-]{1,64}))?\/send$/.exec(url.pathname);
    if (sendChat) {
      let body = {};
      try { body = JSON.parse(await readBody(req) || '{}'); } catch { /* 空的或不是 JSON */ }
      const text = String(body?.text || '').trim();
      if (!text) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: '消息不能为空' }));
        return;
      }
      const chatId = sendChat[1] || chatStore.create(text, { taskId: String(body?.taskId || '') });
      try {
        chatStore.send(chatId, text);
      } catch (error) {
        res.writeHead(409);
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, id: chatId }));
      return;
    }
    // 人工接入：为一条任务找到或新建绑定的会话（第一条消息会自动带上任务上下文），返回会话 id
    const intervene = req.method === 'POST' && /^\/ui\/chats\/task$/.exec(url.pathname);
    if (intervene) {
      let body = {};
      try { body = JSON.parse(await readBody(req) || '{}'); } catch { /* 空的或不是 JSON */ }
      const taskId = String(body?.taskId || '');
      if (!taskId) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: '缺少任务 id' }));
        return;
      }
      const existing = chatStore.list().find(item => item.taskId === taskId);
      if (existing) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, id: existing.id, existed: true }));
        return;
      }
      const id = chatStore.create('', { taskId, context: buildChatContext(body), title: String(body?.title || '').slice(0, 60) });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, id }));
      return;
    }
    // 本机执行日志：任务详情页的“本地执行日志”用。太长时只给结尾，完整内容在文件里
    const taskLog = req.method === 'GET' && /^\/ui\/logs\/([A-Za-z0-9_-]{1,100})$/.exec(url.pathname);
    if (taskLog) {
      let content = '';
      try {
        content = fs.readFileSync(taskLogPath(taskLog[1]), 'utf8');
      } catch { /* 这个任务还没有本地日志 */ }
      const tail = 80 * 1024;
      const size = Buffer.byteLength(content);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        exists: Boolean(content),
        path: taskLogPath(taskLog[1]),
        size,
        truncated: size > tail,
        content: size > tail ? `[… 已省略前面 ${Math.round((size - tail) / 1024)} KB …]\n${content.slice(-tail)}` : content
      }));
      return;
    }
  } catch (error) {
    // 响应头已经发出去时没法再报错，只能把连接结束掉
    if (res.headersSent) return res.end();
    res.writeHead(error.status === 404 ? 404 : 502);
    res.end(JSON.stringify({ error: describeError(error) }));
    return;
  }

  notFound(res);
});

function notFound(res) {
  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
}

// 把请求体读成字符串
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function mainLoop() {
  // 进程扫描可能比轮询间隔慢，上一轮没结束时不再叠加新一轮
  if (loopRunning) return;
  loopRunning = true;
  try {
    await registerAgent();
    await recoverInterruptedTask();
    if (Date.now() - lastExecCheckAt >= execCheckIntervalMs) await refreshExecState();
    await heartbeat();
    await manageTasks();
    await reportLocalAgents();
    lastError = '';
  } catch (error) {
    lastErrorStatus = error.status || 0;
    lastError = describeError(error);
    console.error(`[LiteFlow Client] ${lastError}`);
  } finally {
    loopRunning = false;
  }
}

server.listen(port, host, async () => {
  const pageUrl = localPageUrl(host, server.address().port);
  console.log(`LiteFlow agent client listening on http://${host}:${port}`);
  console.log(`本机页面：${pageUrl}`);
  console.log(`LiteFlow server: ${liteflowUrl}`);
  if (isHosted) {
    // 桌面外壳从输出里认这一行，拿到页面的地址再去显示
    console.log(`LITEFLOW_UI_URL=${pageUrl}`);
    watchDesktopControl();
  } else if (pageUrl && openBrowserOnStart) {
    openBrowser(pageUrl);
  }
  await mainLoop();
  setInterval(mainLoop, pollIntervalMs);
});

// 由桌面外壳启动时，外壳通过标准输入通知退出：收到 quit，或者输入被关闭（外壳已经不在了）
function watchDesktopControl() {
  let quitting = false;
  const quit = () => {
    if (quitting) return;
    quitting = true;
    shutdown();
  };
  // 外壳按行发指令：quit 是退出；LITEFLOW_PERMISSION=… 是 MCP 权限弹窗的应答（见 askShellPermission）
  let carry = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    carry += chunk;
    let at;
    while ((at = carry.indexOf('\n')) >= 0) {
      const line = carry.slice(0, at).trim();
      carry = carry.slice(at + 1);
      if (!line) continue;
      if (line === 'quit') return quit();
      if (line.startsWith('LITEFLOW_PERMISSION=')) {
        const resolve = pendingPermission;
        pendingPermission = null;
        resolve?.(line.slice('LITEFLOW_PERMISSION='.length).trim());
      }
    }
  });
  process.stdin.on('end', quit);
  // 外壳先关掉了输入时会报错，这本身就表示该退出了
  process.stdin.on('error', quit);
}

// 双击运行时窗口会随进程一起关掉：出错后等用户按回车再退出，不然看不到原因
function pauseBeforeExit() {
  if (!isPackaged || !process.stdin.isTTY) return Promise.resolve();
  return new Promise(resolve => readline.createInterface({ input: process.stdin }).question('按回车键关闭窗口。', resolve));
}

// 这个地址上跑的是不是客户端
async function isOurClient(pageUrl) {
  try {
    const response = await fetch(pageUrl.replace(/\/ui$/, '/health'), { signal: AbortSignal.timeout(2000) });
    return (await response.json()).service === 'liteflow-agent-client';
  } catch {
    return false;
  }
}

server.on('error', async error => {
  if (error.code !== 'EADDRINUSE') {
    console.error(`[LiteFlow Client] 监听 ${host}:${port} 失败：${error.message}`);
  } else {
    const pageUrl = localPageUrl(host, port);
    if (pageUrl && await isOurClient(pageUrl)) {
      // 多数情况是客户端已经开着：告诉用户页面在哪，并按设置打开它
      console.log(`[LiteFlow Client] 客户端已经在运行，页面在 ${pageUrl}。`);
      if (openBrowserOnStart) openBrowser(pageUrl);
    } else {
      console.error(`[LiteFlow Client] 端口 ${port} 已被占用，客户端没有启动：另一个程序在用这个端口，关掉它，或者改 CLIENT_PORT 后再启动。`);
    }
  }
  await pauseBeforeExit();
  process.exit(1);
});

async function shutdown() {
  // 正在执行时先结束智能体并把任务标记为失败，下次可以在页面上重新执行
  if (running) {
    const done = running.done;
    if (running.phase === 'executing') {
      running.abortReason = 'shutdown';
      running.controller.abort();
    }
    await Promise.race([done, new Promise(resolve => setTimeout(resolve, 10000))]);
  }
  if (agentId) {
    try { await request('PATCH', `/api/agents/${encodeURIComponent(agentId)}`, { status: 'offline', isActive: false }); } catch {}
  }
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
