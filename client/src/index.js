import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanLocalAgents } from './localAgents.js';
import { createSkillUploader } from './resourceUpload.js';
import { EXEC_PERMISSIONS, buildPrompt, execProblem, runAgent, supportsExec } from './taskRunner.js';

const envPath = fileURLToPath(new URL('../.env', import.meta.url));
if (fs.existsSync(envPath)) {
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

const agentIdPath = fileURLToPath(new URL('../.agent-id', import.meta.url));
const runningTaskPath = fileURLToPath(new URL('../.running-task', import.meta.url));
const hostname = os.hostname();
const apiToken = process.env.API_TOKEN || '';
const liteflowUrl = (process.env.LITEFLOW_URL || 'http://127.0.0.1:3999').replace(/\/$/, '');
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
const execEnabled = ['1', 'true', 'on', 'yes'].includes((process.env.EXEC_ENABLED || '').trim().toLowerCase());
const execPermission = EXEC_PERMISSIONS.includes(process.env.EXEC_PERMISSION) ? process.env.EXEC_PERMISSION : 'workspace';
const execAgent = process.env.EXEC_AGENT || 'codex';
const execTimeoutMs = Number(process.env.EXEC_TIMEOUT_MS) > 0 ? Number(process.env.EXEC_TIMEOUT_MS) : 30 * 60 * 1000;
const execCheckIntervalMs = 60000;
const startedAt = new Date().toISOString();
let agentId = loadAgentId();
let lastSyncAt = null;
let lastError = '';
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
    }
  }
  // 只有本机会让它执行任务的智能体才标记为可执行，页面上据此提示
  const agents = localAgents.map(agent => ({ ...agent, executable: execReady && supportsExec(agent.key) && Boolean(agent.path) }));
  const result = await request('POST', '/api/agents/report', { node: { hostname, platform: process.platform }, agents });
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

async function reportOutcome(task, agentKey, outcome) {
  const current = running;
  current.phase = 'reporting';
  const result = { ...outcome, hostname, workdir: execWorkdir, permission: execPermission };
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
  await finishTask(task.id, { status: result.status, result });
}

function startTask(task, agentKey) {
  const controller = new AbortController();
  running = { taskId: task.id, agentKey, agentId: task.assigneeAgentId, phase: 'executing', controller };
  // 记下正在执行的任务，进程被强制结束后下次启动据此把任务标记为失败
  fs.writeFileSync(runningTaskPath, JSON.stringify({ taskId: task.id, agentKey, startedAt: new Date().toISOString() }));
  console.log(`[LiteFlow Client] 开始执行任务：${task.title}（${agentKey}）`);
  running.done = runAgent({ agentKey, prompt: buildPrompt(task), workdir: execWorkdir, permission: execPermission, timeoutMs: execTimeoutMs, signal: controller.signal })
    .then(outcome => reportOutcome(task, agentKey, outcome))
    .catch(error => console.error(`[LiteFlow Client] 结果没有上报成功，稍后重试：${error instanceof Error ? error.message : String(error)}`));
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

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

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
    const detail = error instanceof Error ? error.message : String(error);
    lastError = detail === 'fetch failed'
      ? `无法连接 LiteFlow 主服务 ${liteflowUrl}：请检查地址、网络可达性、主服务监听地址和防火墙`
      : detail;
    console.error(`[LiteFlow Client] ${lastError}`);
  } finally {
    loopRunning = false;
  }
}

server.listen(port, host, async () => {
  console.log(`LiteFlow agent client listening on http://${host}:${port}`);
  console.log(`LiteFlow server: ${liteflowUrl}`);
  await mainLoop();
  setInterval(mainLoop, pollIntervalMs);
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
