import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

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
const startedAt = new Date().toISOString();
let agentId = process.env.AGENT_ID || '';
let currentTask = null;
let lastSyncAt = null;
let lastError = '';

function getPrimaryLanAddress() {
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const address of interfaces || []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return '127.0.0.1';
}

async function request(method, path, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  let response;
  try {
    response = await fetch(`${liteflowUrl}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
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
  if (!response.ok) throw new Error(typeof data === 'object' ? data.error || `HTTP ${response.status}` : `HTTP ${response.status}`);
  return data;
}

async function registerAgent() {
  const payload = {
    name: process.env.AGENT_NAME || `LiteFlow ${process.platform} Agent`,
    description: process.env.AGENT_DESCRIPTION || `Node agent on ${os.hostname()}`,
    status: 'online',
    roleId: process.env.AGENT_ROLE_ID || undefined,
    isActive: true,
    healthUrl: `http://${advertiseHost}:${port}/health`,
    probeMethod: 'GET',
    probeTimeoutMs: 5000,
    expectedStatus: 200,
    metadata: {
      platform: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      nodeVersion: process.version,
      startedAt
    },
    skills: [],
    mcpServers: []
  };

  if (agentId) {
    try {
      const agent = await request('PATCH', `/api/agents/${encodeURIComponent(agentId)}`, payload);
      agentId = agent.id;
      return;
    } catch (error) {
      if (!String(error.message).includes('404')) throw error;
    }
  }

  const agent = await request('POST', '/api/agents', payload);
  agentId = agent.id;
}

async function syncTasks() {
  if (!agentId) return;
  const tasks = await request('GET', `/api/tasks?assigneeAgentId=${encodeURIComponent(agentId)}&status=assigned`);
  const assigned = tasks.find(task => task.status === 'assigned') || null;
  if (!assigned) {
    if (currentTask) currentTask = null;
    return;
  }

  if (!currentTask || currentTask.id !== assigned.id) {
    currentTask = assigned;
    await request('PATCH', `/api/tasks/${encodeURIComponent(assigned.id)}`, {
      status: 'running',
      result: null
    });
  }
}

async function heartbeat() {
  if (!agentId) return;
  await request('PATCH', `/api/agents/${encodeURIComponent(agentId)}`, {
    status: 'online',
    isActive: true,
    metadata: {
      platform: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      nodeVersion: process.version,
      startedAt
    }
  });
  lastSyncAt = new Date().toISOString();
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
      hostname: os.hostname(),
      agentId,
      currentTask: currentTask?.id || null,
      startedAt,
      lastSyncAt,
      lastError
    }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200);
    res.end(JSON.stringify({ agentId, platform: process.platform, hostname: os.hostname(), liteflowUrl }));
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

async function mainLoop() {
  try {
    await registerAgent();
    await heartbeat();
    await syncTasks();
    lastError = '';
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    lastError = detail === 'fetch failed'
      ? `无法连接 LiteFlow 主服务 ${liteflowUrl}：请检查地址、网络可达性、主服务监听地址和防火墙`
      : detail;
    console.error(`[LiteFlow Client] ${lastError}`);
  }
}

server.listen(port, host, async () => {
  console.log(`LiteFlow agent client listening on http://${host}:${port}`);
  console.log(`LiteFlow server: ${liteflowUrl}`);
  await mainLoop();
  setInterval(mainLoop, pollIntervalMs);
});

process.on('SIGINT', async () => {
  if (agentId) {
    try { await request('PATCH', `/api/agents/${encodeURIComponent(agentId)}`, { status: 'offline', isActive: false }); } catch {}
  }
  server.close(() => process.exit(0));
});

process.on('SIGTERM', async () => {
  if (agentId) {
    try { await request('PATCH', `/api/agents/${encodeURIComponent(agentId)}`, { status: 'offline', isActive: false }); } catch {}
  }
  server.close(() => process.exit(0));
});
