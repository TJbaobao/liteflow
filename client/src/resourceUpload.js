import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_CATALOG } from './localAgents.js';

// 和主服务的上限保持一致；超过时在这里就停下来，不白白传一遍
const LIMITS = { maxFiles: 300, maxTotalBytes: 20 * 1024 * 1024, maxFileBytes: 5 * 1024 * 1024 };
// 这些目录不是技能本身的内容，而且可能很大
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', '__pycache__']);
// 同一个请求失败后隔这么久再试，网络不通时不会每轮上报都重传
const RETRY_INTERVAL_MS = 60000;

// 文本文件按原样传，其余（图片、文档等）按 base64 传
function isText(data) {
  if (data.subarray(0, Math.min(data.length, 8192)).includes(0)) return false;
  return Buffer.from(data.toString('utf8'), 'utf8').equals(data);
}

// 把技能目录收成一个文件列表；任何一项超过上限都整体放弃并说明原因
export function collectSkillFiles(directory) {
  const files = [];
  let total = 0;
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // 目录里的链接不跟进，避免带出技能目录以外的大范围内容
        if (!SKIPPED_DIRECTORIES.has(entry.name)) {
          const problem = walk(path.join(current, entry.name), relative);
          if (problem) return problem;
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= LIMITS.maxFiles) return `文件数量超过上限（最多 ${LIMITS.maxFiles} 个）`;
      const data = fs.readFileSync(path.join(current, entry.name));
      if (data.length > LIMITS.maxFileBytes) return `单个文件超过上限（最多 ${LIMITS.maxFileBytes / 1024 / 1024} MB）：${relative}`;
      total += data.length;
      if (total > LIMITS.maxTotalBytes) return `文件总大小超过上限（最多 ${LIMITS.maxTotalBytes / 1024 / 1024} MB）`;
      files.push(isText(data)
        ? { path: relative, encoding: 'utf8', content: data.toString('utf8') }
        : { path: relative, encoding: 'base64', content: data.toString('base64') });
    }
    return '';
  };
  try {
    const problem = walk(directory, '');
    return problem ? { files: [], error: problem } : { files, error: '' };
  } catch (error) {
    return { files: [], error: `读取技能目录失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

// 某个智能体的技能目录下名为 skill 的目录；找不到返回空字符串
export function findSkillDirectory(agentKey, skill) {
  const entry = AGENT_CATALOG.find(item => item.key === agentKey);
  // 只按名称在它自己的技能目录下找，不接受带路径的名称
  if (!entry || typeof skill !== 'string' || !skill || skill === '.' || skill === '..' || /[\\/\u0000-\u001f]/.test(skill)) return '';
  for (const directory of entry.skillsDirs) {
    const candidate = path.join(os.homedir(), directory, skill);
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch { /* 这个目录下没有就换下一个 */ }
  }
  return '';
}

// 处理主服务在上报响应里附带的上传请求。send(path, body) 失败时返回原因，成功返回空字符串
export function createSkillUploader({ hostname, send, log = () => {} }) {
  const attempted = new Map();
  return {
    async handle(requests) {
      for (const request of Array.isArray(requests) ? requests : []) {
        if (typeof request?.resourceId !== 'string' || Date.now() - (attempted.get(request.resourceId) || 0) < RETRY_INTERVAL_MS) continue;
        attempted.set(request.resourceId, Date.now());
        const agentName = AGENT_CATALOG.find(item => item.key === request.agentKey)?.name || request.agentKey;
        const directory = findSkillDirectory(request.agentKey, request.skill);
        // 找不到目录或者超过上限：把原因告诉主服务，由页面决定要不要换一台机器
        const outcome = directory ? collectSkillFiles(directory) : { files: [], error: `这台机器的 ${agentName} 下没有找到技能目录：${request.skill}` };
        const base = `/api/resources/${encodeURIComponent(request.resourceId)}/files`;
        const body = outcome.error ? { hostname, error: outcome.error } : { hostname, agentKey: request.agentKey, skill: request.skill, files: outcome.files };
        const failure = await send(outcome.error ? `${base}/failed` : base, body);
        if (failure) console.warn(`[LiteFlow Client] 技能文件上传结果没有送达主服务，稍后再试：${request.skill}（${failure}）`);
        else log(outcome.error ? `技能文件没有上传：${request.skill}（${outcome.error}）` : `已上传技能文件：${request.skill}（${outcome.files.length} 个文件）`);
      }
    }
  };
}
