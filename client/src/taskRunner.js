import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { AGENT_CATALOG, findOnPath } from './localAgents.js';

export const EXEC_PERMISSIONS = ['readonly', 'workspace', 'full'];
const HEAD_CHARS = 8 * 1024;
const TAIL_CHARS = 92 * 1024;
const SUMMARY_CHARS = 16 * 1024;
const MAX_PROMPT_CHARS = 200 * 1024;
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u001b\u007f]*(?:\u001b\\|\u007f)?/g;

// 支持非交互执行的智能体及其参数。提示词一律通过标准输入传入，任务内容不会出现在命令行里。
// 只有 Codex 实测过；Gemini CLI 和 Qwen Code 的参数来自官方文档，尚未实测。
export const EXEC_SPECS = {
  // exec 模式没有交互审批，超出沙箱的命令会直接失败；--color never 让输出不带颜色控制符；
  // --json 让输出成为事件流（JSONL），从中能拿到会话 id 和智能体的回复（见 parseCodexEvents）
  codex: {
    json: true,
    args: ({ workdir, permission }) => [
      'exec', '--json', '-', '--cd', workdir, '--skip-git-repo-check', '--color', 'never',
      ...(permission === 'full' ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--sandbox', permission === 'readonly' ? 'read-only' : 'workspace-write'])
    ]
  },
  gemini: {
    args: ({ permission }) => ['--output-format', 'text', '--approval-mode', { readonly: 'plan', workspace: 'auto_edit', full: 'yolo' }[permission]]
  },
  qwen: {
    args: ({ permission }) => ['--output-format', 'text', '--approval-mode', { readonly: 'plan', workspace: 'auto-edit', full: 'yolo' }[permission]]
  }
};

export function supportsExec(agentKey) {
  return Boolean(EXEC_SPECS[agentKey]);
}

export function buildPrompt(task) {
  const payload = task.payload || {};
  // 主服务在领取时附带的阶段说明和前面阶段的执行结果（见主服务 README 的“需求的流转”）；没有规则或前面还没执行过时没有这两段
  const flow = payload.flow;
  const hasFlow = Boolean(flow) && typeof flow === 'object';
  const instruction = hasFlow && flow.instruction ? String(flow.instruction) : '';
  // 按阶段执行时，任务标题和描述是整条需求的内容，智能体只做这个阶段的事。不先说明这一点，澄清、评审这些阶段会照着需求本身直接动手实现
  const lines = instruction
    ? ['这是一条需求流程中的一个阶段。下面的任务标题和描述是整条需求的内容，你只负责“这个阶段要做的事”，其余的工作由其他阶段完成。']
    : ['请在当前工作目录中完成下面的任务。'];
  if (instruction) {
    if (payload.stage) lines.push('', '【需求阶段】', String(payload.stage));
    lines.push('', '【这个阶段要做的事】', instruction);
  }
  lines.push('', '【任务标题】', task.title || '', '', '【任务描述】', task.description || '（无）');
  if (payload.stage && !instruction) lines.push('', '【需求阶段】', String(payload.stage));
  if (payload.prdUrl) lines.push('', '【PRD 链接】', String(payload.prdUrl));
  if (hasFlow) {
    const runs = Array.isArray(flow.runs) ? flow.runs.filter(run => Boolean(run) && typeof run === 'object' && run.stage) : [];
    if (runs.length) {
      const statusLabels = { completed: '完成', failed: '失败', incomplete: '未完成' };
      lines.push('', '【前面阶段的执行结果】', ...runs.map(run => {
        const status = statusLabels[run.status] || String(run.status || '');
        return `- ${[run.stage, run.agentName, status].filter(Boolean).join(' · ')}\n  ${String(run.summary || '').replace(/\r?\n/g, '\n  ')}`;
      }), '', '接着上面的结果做这个阶段的事，已经完成的部分不要重复做。');
    }
  }
  // 主服务下发需求任务时附带的所属团队和团队资产（知识库、代码仓库等的地址）；任务没有所属团队时没有这一项
  const team = payload.team;
  if (team && typeof team === 'object') {
    const intro = [team.name, team.description].filter(Boolean).join('：');
    if (intro) lines.push('', '【所属团队】', String(intro));
    const assets = Array.isArray(team.assets) ? team.assets : [];
    if (assets.length) {
      lines.push('', '【团队资产】', ...assets.map(item => {
        const asset = item && typeof item === 'object' ? item : {};
        return `- ${[asset.type, asset.name].filter(Boolean).join('｜') || '（未命名）'}${asset.url ? ` ${asset.url}` : ''}${asset.description ? `（${asset.description}）` : ''}`;
      }), '', '需要相关的资料或代码时，可以使用上面团队资产的地址。');
    }
  }
  // 按阶段执行时，这个阶段的产出可能就是问题和结论（比如澄清、验收），所以不要求“直接完成需求”，也允许不改文件
  lines.push('', '【要求】',
    instruction ? '1. 把“这个阶段要做的事”真正做完，不要只写计划或步骤；需求里其余的工作留给其他阶段。' : '1. 直接动手完成，不要只给出建议或步骤。',
    '2. 只在当前工作目录内改动文件。',
    '3. 回复的第一行必须写「【结果】完成」或「【结果】未完成」，如实填写；没有做到的任务不要写成完成。',
    instruction
      ? '4. 最后用中文简要汇报：这个阶段做了什么、结论是什么、改动了哪些文件（没有改动就写没有）、如何验证、还有哪些没有完成。'
      : '4. 最后用中文简要汇报：做了什么、改动了哪些文件、如何验证、还有哪些没有完成。');
  return lines.join('\n').slice(0, MAX_PROMPT_CHARS);
}

// 智能体正常退出不代表任务做成了（写不了文件时它也会以 0 退出），所以约定它在回复第一行报告结果。
// 没有按约定写时返回空字符串，退回按退出码判断
export function reportedOutcome(text) {
  return /^\s*【结果】\s*(未完成|完成)/.exec(text || '')?.[1] || '';
}

// 这个智能体能不能在本机执行；不能时返回原因，能时返回空字符串
export function execProblem(agentKey) {
  const entry = AGENT_CATALOG.find(item => item.key === agentKey);
  if (!entry) return `未知的智能体：${agentKey}`;
  if (!supportsExec(agentKey)) return `${entry.name} 暂不支持自动执行`;
  if (!entry.commands.some(name => findOnPath(name))) return `本机找不到 ${entry.commands.join(' 或 ')} 命令`;
  return '';
}

// Windows 上 npm 安装的命令是 .cmd 包装脚本，只能经 cmd.exe 启动。这里传入的只有固定参数和本地路径
// （提示词走标准输入），每一项都用双引号包住；结尾的反斜杠要写成两个，否则会被当成转义符。
function launch(command, args, options) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(command)) return spawn(command, args, options);
  const quote = value => `"${String(value).replace(/(\\+)$/, '$1$1')}"`;
  const line = [command, ...args].map(quote).join(' ');
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...options, windowsVerbatimArguments: true });
}

// 结束整个进程树：智能体会再启动子进程，只结束它自己会留下残余
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {});
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* 进程已经退出 */ } }
  setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 进程已经退出 */ } }, 5000).unref();
}

// 只保留输出的开头和结尾，中间部分丢弃，避免长时间执行的日志撑爆主服务的请求体
function createCapture() {
  let head = '';
  let tail = '';
  let total = 0;
  return {
    push(text) {
      total += text.length;
      if (head.length < HEAD_CHARS) head = (head + text).slice(0, HEAD_CHARS);
      tail = (tail + text).slice(-TAIL_CHARS);
    },
    text() {
      const kept = head.length + tail.length - total;
      if (kept <= 0) return total > head.length + tail.length ? `${head}\n[… 已省略中间的输出 …]\n${tail}` : head + tail;
      return head + tail.slice(kept);
    },
    total: () => total
  };
}

const stripAnsi = text => text.replace(ANSI_PATTERN, '');

// codex exec --json 的事件流里：thread.started 给出会话 id，agent_message 是智能体的回复文本。
// 解析不了的行（旧版本、进度提示）忽略
function parseCodexEvents(text) {
  let threadId = '';
  const replies = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') threadId = event.thread_id;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string' && event.item.text.trim()) {
      replies.push(event.item.text);
    }
  }
  return { threadId, reply: replies.join('\n\n') };
}

// 执行一个任务并返回结果。reason：exit 进程正常结束，timeout 超时，aborted 被中止（signal 触发），error 没能启动。
// logPath 给了就把输出原样追加到那个文件（完整过程留在本机），并负责写收尾的几行
export function runAgent({ agentKey, prompt, workdir, permission, timeoutMs, signal, logPath, codexHome }) {
  const entry = AGENT_CATALOG.find(item => item.key === agentKey);
  return new Promise(resolve => {
    const startedAt = new Date().toISOString();
    const started = Date.now();
    const base = { executor: agentKey, executorName: entry?.name || agentKey, startedAt };
    const problem = execProblem(agentKey);
    if (problem) {
      resolve({ ...base, finishedAt: startedAt, durationMs: 0, reason: 'error', error: problem, exitCode: null, reported: '', summary: '', output: '', outputChars: 0, truncated: false });
      return;
    }
    const command = entry.commands.map(name => findOnPath(name)).find(Boolean);
    const output = createCapture();
    const stdout = createCapture();
    // 完整过程流式写进本机的日志文件，内存里只留摘要要用的部分
    let logStream;
    try {
      if (logPath) logStream = fs.createWriteStream(logPath, { flags: 'a', encoding: 'utf8' });
    } catch (error) {
      console.warn(`[LiteFlow Client] 执行日志写不了 ${logPath}：${error instanceof Error ? error.message : String(error)}`);
    }
    let child;
    try {
      // codexHome 给了（拒绝 MCP 的运行）就覆盖 CODEX_HOME，让 Codex 读剔除了 MCP 的临时配置
      const env = codexHome ? { ...process.env, CODEX_HOME: codexHome } : process.env;
      child = launch(command, EXEC_SPECS[agentKey].args({ workdir, permission }), { cwd: workdir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    } catch (error) {
      resolve({ ...base, finishedAt: new Date().toISOString(), durationMs: Date.now() - started, reason: 'error', error: error instanceof Error ? error.message : String(error), exitCode: null, reported: '', summary: '', output: '', outputChars: 0, truncated: false });
      return;
    }
    let settled = false;
    let stopReason = '';
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const stop = reason => {
      if (stopReason || settled) return;
      stopReason = reason;
      killTree(child);
    };
    const onAbort = () => stop('aborted');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    // 标准输出只有智能体最后的回复（Codex）或主要结果，进度信息走标准错误，两者合起来作为完整输出
    child.stdout.on('data', text => { stdout.push(text); output.push(text); logStream?.write(text); });
    child.stderr.on('data', text => { output.push(text); logStream?.write(text); });
    // 提示词通过标准输入传入。进程不读输入或提前退出时写入会报错，可以忽略
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);

    const finishWithLog = outcome => {
      if (logStream) {
        logStream.write(`\n【结束】${outcome.reason || 'exit'} · 退出码 ${outcome.exitCode ?? '-'} · 用时 ${Math.round((Date.now() - started) / 1000)} 秒\n`);
        logStream.end();
      }
      finish(outcome);
    };
    child.on('error', error => finishWithLog({ ...base, finishedAt: new Date().toISOString(), durationMs: Date.now() - started, reason: 'error', error: error instanceof Error ? error.message : String(error), exitCode: null, reported: '', summary: '', output: stripAnsi(output.text()), outputChars: output.total(), truncated: output.total() > HEAD_CHARS + TAIL_CHARS }));
    child.on('close', (code, exitSignal) => {
      const rawText = stripAnsi(stdout.text()).trim();
      // codex --json 的事件流要重新拼出回复文本；其他智能体或解析不出来时退回原始文本
      const parsed = EXEC_SPECS[agentKey].json ? parseCodexEvents(rawText) : { threadId: '', reply: rawText };
      const summaryText = parsed.reply || rawText;
      finishWithLog({
        ...base,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        reason: stopReason || 'exit',
        error: '',
        exitCode: code,
        exitSignal: exitSignal || '',
        threadId: parsed.threadId,
        reported: reportedOutcome(summaryText),
        summary: summaryText.length > SUMMARY_CHARS ? `[… 前面部分已省略 …]\n${summaryText.slice(-SUMMARY_CHARS)}` : summaryText,
        output: stripAnsi(output.text()),
        outputChars: output.total(),
        truncated: output.total() > HEAD_CHARS + TAIL_CHARS
      });
    });
  });
}

// 和本机 Codex 聊一轮：threadId 为空时开新会话，否则接着那个会话续聊。
// 续聊时 codex 的 resume 子命令不接受沙箱参数，会沿用会话自己的设置；新会话按 permission 配沙箱
export function runCodexTurn({ prompt, workdir, permission, threadId = '', timeoutMs, signal }) {
  const entry = AGENT_CATALOG.find(item => item.key === 'codex');
  return new Promise(resolve => {
    const startedAt = new Date().toISOString();
    const started = Date.now();
    const base = { executor: 'codex', executorName: entry?.name || 'codex', startedAt };
    const problem = execProblem('codex');
    if (problem) {
      resolve({ ...base, finishedAt: startedAt, durationMs: 0, reason: 'error', error: problem, exitCode: null, threadId: threadId, reply: '' });
      return;
    }
    const command = entry.commands.map(name => findOnPath(name)).find(Boolean);
    const args = threadId
      ? ['exec', 'resume', '--json', '--skip-git-repo-check', threadId, '-']
      : [
          'exec', '--json', '-', '--cd', workdir, '--skip-git-repo-check', '--color', 'never',
          ...(permission === 'full' ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--sandbox', permission === 'readonly' ? 'read-only' : 'workspace-write'])
        ];
    const output = createCapture();
    const stdout = createCapture();
    let child;
    try {
      child = launch(command, args, { cwd: workdir, env: process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    } catch (error) {
      resolve({ ...base, finishedAt: new Date().toISOString(), durationMs: Date.now() - started, reason: 'error', error: error instanceof Error ? error.message : String(error), exitCode: null, threadId, reply: '' });
      return;
    }
    let settled = false;
    let stopReason = '';
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const stop = reason => {
      if (stopReason || settled) return;
      stopReason = reason;
      killTree(child);
    };
    const onAbort = () => stop('aborted');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', text => { stdout.push(text); output.push(text); });
    child.stderr.on('data', text => output.push(text));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);

    child.on('error', error => finish({ ...base, finishedAt: new Date().toISOString(), durationMs: Date.now() - started, reason: 'error', error: error instanceof Error ? error.message : String(error), exitCode: null, threadId, reply: '' }));
    child.on('close', code => {
      const parsed = parseCodexEvents(stripAnsi(stdout.text()));
      finish({
        ...base,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        reason: stopReason || 'exit',
        error: '',
        exitCode: code,
        threadId: parsed.threadId || threadId,
        reply: parsed.reply,
        output: stripAnsi(output.text())
      });
    });
  });
}
