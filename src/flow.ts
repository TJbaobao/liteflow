// 需求迭代看板的流转：阶段名单、每个阶段的规则、进入阶段时按角色找负责人并派活、流转记录。
// 规则存在 settings 表里，每次用到时读取，页面上改完立即生效
import crypto from 'node:crypto';
import { z } from 'zod';
import { db } from './database.js';

export const REQUIREMENT_STAGES = ['需求登记', '需求澄清', 'PRD待评审', '待开发', '开发中', '待测试', '待验收', '待回归', '已发布'] as const;
export type RequirementStage = (typeof REQUIREMENT_STAGES)[number];

// execute 智能体执行，完成后自动进入下一阶段；是最后一个阶段时，执行完就算走完
// confirm 智能体执行，完成后等人点“通过”
// wait    不执行，等人点“通过”（第一个阶段是“开始”，最后一个是“确认发布”）
// pass    不停留，直接进入下一阶段；是最后一个阶段时，进来就算走完
export const STAGE_KINDS = ['execute', 'confirm', 'wait', 'pass'] as const;
export type StageKind = (typeof STAGE_KINDS)[number];
export const STAGE_KIND_LABELS: Record<StageKind, string> = {
  execute: '智能体执行，完成后自动流转',
  confirm: '智能体执行，完成后等人通过',
  wait: '不执行，等人通过',
  pass: '不停留，直接进入下一阶段'
};

export interface FlowRule {
  name: RequirementStage;
  kind: StageKind;
  roleId: string;
  instruction: string;
}

export function defaultFlowRules(): FlowRule[] {
  // 默认的分工：需求登记、需求澄清、PRD 评审由人点“开始”“通过”才往下走；评审通过后开发、测试、验收、回归自动执行，
  // 走完自动标记为已发布。执行没做完或出错时停下来等人在页面上处理（见 enterStage 和完成上报的处理）
  return [
    { name: '需求登记', kind: 'wait', roleId: '', instruction: '' },
    { name: '需求澄清', kind: 'confirm', roleId: 'role_product', instruction: '逐条列出需求中不明确的地方和需要确认的问题，给出你的理解和建议。' },
    { name: 'PRD待评审', kind: 'confirm', roleId: 'role_product', instruction: '根据需求和澄清结果整理 PRD 要点（功能范围、流程、异常情况），供评审使用。' },
    { name: '待开发', kind: 'pass', roleId: '', instruction: '' },
    { name: '开发中', kind: 'execute', roleId: 'role_development', instruction: '按需求和 PRD 完成开发：先查看当前目录里已有的代码和前面阶段留下的文件，再动手实现。' },
    { name: '待测试', kind: 'execute', roleId: 'role_test', instruction: '为这次改动补充测试并执行，输出测试结果和发现的问题。' },
    { name: '待验收', kind: 'execute', roleId: 'role_product', instruction: '对照需求、澄清结果和 PRD 逐项验收这次改动，说明每一项是否满足。有不满足的地方时，在回复第一行写「【结果】未完成」并列出原因。' },
    { name: '待回归', kind: 'execute', roleId: 'role_test', instruction: '执行回归测试，确认已有功能没有受影响，输出回归结论。' },
    { name: '已发布', kind: 'pass', roleId: '', instruction: '' }
  ];
}

const flowRuleSchema = z.object({
  name: z.enum(REQUIREMENT_STAGES),
  kind: z.enum(STAGE_KINDS),
  roleId: z.string().max(80),
  instruction: z.string().trim().max(1000)
});
const flowRulesSchema = z.array(flowRuleSchema).length(REQUIREMENT_STAGES.length);
const FLOW_SETTINGS_KEY = 'requirement_flow';
// 流转记录里每条结论最多留这么多字；完整输出只在最近一次执行的结果里
const EVENT_SUMMARY_CHARS = 4000;

// 任务的内容在数据库里是 JSON 文本，刚经过校验的请求里已经是对象：两种都接受
function parseJson(text: unknown, fallback: unknown) {
  if (text && typeof text === 'object') return text;
  if (typeof text !== 'string') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

export function isRequirementStage(stage: unknown): stage is RequirementStage {
  return REQUIREMENT_STAGES.includes(stage as RequirementStage);
}

export function nextStageOf(stage: string): string {
  const index = REQUIREMENT_STAGES.indexOf(stage as RequirementStage);
  return index >= 0 && index < REQUIREMENT_STAGES.length - 1 ? REQUIREMENT_STAGES[index + 1] : '';
}

// 需求所在的阶段：不是需求（比如工作流生成的任务）时返回空字符串
export function requirementStageOf(row: { payload?: unknown }): RequirementStage | '' {
  const payload = parseJson(row?.payload, {});
  const stage = payload && typeof payload === 'object' ? (payload as { stage?: unknown }).stage : undefined;
  return isRequirementStage(stage) ? stage : '';
}

const inOrder = (rules: FlowRule[]) => rules.every((rule, index) => rule.name === REQUIREMENT_STAGES[index]);

export function flowRules(): FlowRule[] {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(FLOW_SETTINGS_KEY) as { value: string } | undefined;
  const parsed = flowRulesSchema.safeParse(parseJson(row?.value, null));
  // 没有保存过，或者保存的内容已经不合要求（比如阶段名单变了），用默认规则
  return parsed.success && inOrder(parsed.data) ? parsed.data : defaultFlowRules();
}

export function ruleFor(stage: string): FlowRule | undefined {
  return flowRules().find(rule => rule.name === stage);
}

export function saveFlowRules(input: unknown): { rules: FlowRule[]; error?: undefined } | { error: string } {
  const parsed = flowRulesSchema.safeParse(input);
  if (!parsed.success) return { error: '流转规则不合要求：每个阶段都要选择处理方式，阶段说明最多 1000 个字' };
  if (!inOrder(parsed.data)) return { error: '流转规则需要按顺序包含全部 9 个阶段' };
  for (const rule of parsed.data) {
    // 由智能体执行的阶段要知道交给谁：按角色在所属团队里找
    if (!rule.roleId && (rule.kind === 'execute' || rule.kind === 'confirm')) return { error: `“${rule.name}”由智能体执行，需要选择对应的角色` };
    if (rule.roleId && !db.prepare('SELECT 1 FROM roles WHERE id=?').get(rule.roleId)) return { error: `“${rule.name}”对应的角色已不存在，请重新选择` };
  }
  // 不执行的阶段用不到角色和说明，存下来时清掉
  const rules = parsed.data.map(rule => rule.kind === 'execute' || rule.kind === 'confirm' ? rule : { ...rule, roleId: '', instruction: '' });
  db.prepare('INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at')
    .run(FLOW_SETTINGS_KEY, JSON.stringify(rules), new Date().toISOString());
  return { rules };
}

// 心跳超过这个时间没有更新就算离线，和 organization.ts 里判断智能体状态的写法一致
const heartbeatStaleMs = Number(process.env.HEARTBEAT_STALE_MS);
const HEARTBEAT_STALE_MS = Number.isFinite(heartbeatStaleMs) && heartbeatStaleMs > 0 ? heartbeatStaleMs : 30000;

function isOnline(agent: any) {
  const stale = Boolean(agent.last_heartbeat_at && Date.now() - Date.parse(agent.last_heartbeat_at) > HEARTBEAT_STALE_MS);
  return !stale && (agent.status === 'online' || agent.status === 'busy');
}

// 自动流转只把活交给能自动执行的成员：客户端上报智能体时写下的标记
function canExecute(agent: any) {
  return parseJson(agent.metadata, {})?.canExecute === true;
}

// 智能体的全部角色。agents.role_ids 是角色 ID 的数组，第一个是主角色（agents.role_id）；一个智能体可以担任多个角色
export function agentRoles(agent: any): string[] {
  const parsed = parseJson(agent.role_ids, []);
  const ids = Array.isArray(parsed) ? [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item !== ''))] : [];
  if (agent.role_id && !ids.includes(agent.role_id)) ids.unshift(agent.role_id);
  return ids;
}

export interface StageOwner {
  agent: any | null;
  // 找不到时的原因，页面上直接显示
  reason: string;
}

// 需求进入某个阶段时交给谁：所属团队里担任这个角色的成员。禁用的不参与；能自动执行的优先，其次在线的，再选手头任务少的
export function stageOwner(teamId: unknown, roleId: string): StageOwner {
  if (!roleId) return { agent: null, reason: '' };
  if (!teamId) return { agent: null, reason: '这条需求没有所属团队，请手动指派' };
  const role = db.prepare('SELECT name FROM roles WHERE id=?').get(roleId) as { name: string } | undefined;
  if (!role) return { agent: null, reason: '流转规则里对应的角色已不存在，请在流转设置里重新选择' };
  const members = (db.prepare('SELECT a.* FROM team_members tm JOIN agents a ON a.id=tm.agent_id WHERE tm.team_id=? ORDER BY a.name').all(teamId) as any[])
    .filter(agent => agentRoles(agent).includes(roleId));
  // 禁用的成员不自动派任务（比如暂时不该接到任务的机器）；需要时在页面上手动指派
  const enabled = members.filter(agent => agent.status !== 'disabled');
  const candidates = enabled.filter(canExecute);
  if (!candidates.length) {
    if (!members.length) return { agent: null, reason: `团队里没有“${role.name}”角色的成员` };
    if (!enabled.length) return { agent: null, reason: `团队里“${role.name}”角色的成员都已禁用，请手动指派` };
    return { agent: null, reason: `团队里“${role.name}”角色的成员都不能自动执行，请手动处理或改派` };
  }
  const countActive = db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE assignee_agent_id=? AND status IN ('assigned','running')");
  const rank = (agent: any) => [isOnline(agent) ? 0 : 1, (countActive.get(agent.id) as { count: number }).count, String(agent.name)] as const;
  // 查询按名称排过序，这里只在手头任务数或在线状态不同时才需要调整先后
  candidates.sort((a, b) => {
    const left = rank(a);
    const right = rank(b);
    return left[0] - right[0] || left[1] - right[1] || (left[2] < right[2] ? -1 : left[2] > right[2] ? 1 : 0);
  });
  return { agent: candidates[0], reason: '' };
}

export interface FlowEvent {
  taskId: string;
  // run 一次执行结束；enter 进入某个阶段；done 走到最后确认完成
  type: 'run' | 'enter' | 'done';
  stage: string;
  // auto 由规则自动触发；user 由人在页面上触发
  source?: 'auto' | 'user';
  agent?: { id: string; name: string } | null;
  status?: string;
  summary?: string;
  note?: string;
}

export function recordEvent(event: FlowEvent) {
  db.prepare('INSERT INTO task_events (id,task_id,type,stage,agent_id,agent_name,status,summary,source,note,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
    `event_${crypto.randomUUID()}`, event.taskId, event.type, event.stage, event.agent?.id ?? null, event.agent?.name ?? '',
    event.status ?? '', (event.summary ?? '').slice(0, EVENT_SUMMARY_CHARS), event.source ?? '', event.note ?? '', new Date().toISOString()
  );
}

export function taskEvents(taskId: string) {
  return db.prepare('SELECT type,stage,agent_id AS agentId,agent_name AS agentName,status,summary,source,note,created_at AS createdAt FROM task_events WHERE task_id=? ORDER BY rowid').all(taskId);
}

// 需求走完：记下已发布的标记（页面上显示“已完成”，不再显示按钮）和最后一笔流转记录。note 说明是怎么走完的
export function completeRequirement(taskId: string, stage: string, source: 'auto' | 'user', note: string) {
  const task = db.prepare('SELECT payload FROM tasks WHERE id=?').get(taskId) as { payload: string } | undefined;
  const payload = parseJson(task?.payload, {}) as Record<string, unknown>;
  db.prepare("UPDATE tasks SET status='completed',payload=?,updated_at=? WHERE id=?").run(JSON.stringify({ ...payload, stage, published: true }), new Date().toISOString(), taskId);
  recordEvent({ taskId, type: 'done', stage, source, note });
}

// assigneeAgentId：不传时按规则找负责人；空字符串表示明确不指派（进入这个阶段但不执行）；否则用指定的智能体
export type EnterOptions = { source: 'auto' | 'user'; assigneeAgentId?: string };

function writeTask(taskId: string, status: string, assignee: string | null, resultText: string | null, payload: Record<string, unknown>) {
  db.prepare('UPDATE tasks SET status=?,assignee_agent_id=?,result=?,payload=?,updated_at=? WHERE id=?').run(status, assignee, resultText, JSON.stringify(payload), new Date().toISOString(), taskId);
}

// 把需求送进某个阶段：按这个阶段的规则决定要不要执行、交给谁，并记一笔流转记录。
// 返回停下来的原因（空字符串表示已经安排好，或者是在等人点“通过”）
export function enterStage(taskId: string, stage: string, options: EnterOptions): string {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as any;
  const payload = parseJson(task.payload, {}) as Record<string, unknown>;
  // published 是确认发布时记下的标记：需求离开“已发布”再回来时要重新确认
  delete payload.published;
  const rule = ruleFor(stage);
  const kind = rule?.kind ?? 'wait';
  const next = nextStageOf(stage);
  const source = options.source;
  // 挂起中的需求只换阶段和负责人，解除挂起时再按这个阶段处理：默认是等人点“通过”，要执行的再改成重新排队
  const suspended = task.status === 'cancelled';
  const stagePayload = suspended ? { ...payload, stage, statusBeforeSuspend: 'pending' } : { ...payload, stage };

  // 不停留的阶段只留一笔记录，直接进下一个
  if (kind === 'pass' && next) {
    recordEvent({ taskId, type: 'enter', stage, source, note: '不停留，直接进入下一阶段' });
    return enterStage(taskId, next, options);
  }

  // 最后一个阶段不用停留：进来就算走完，不需要人确认。挂起中的需求照旧等解除挂起
  if (kind === 'pass' && !suspended) {
    recordEvent({ taskId, type: 'enter', stage, source });
    completeRequirement(taskId, stage, source, source === 'auto' ? '前面的阶段都已完成，自动标记为已发布' : '进入最后一个阶段，自动完成');
    return '';
  }

  if (kind === 'wait' || kind === 'pass') {
    // 这个阶段不执行：撤掉还在排队或已经失败的执行，其余状态保持，等人点“通过”
    const status = !suspended && ['assigned', 'running', 'failed'].includes(task.status) ? 'pending' : task.status;
    writeTask(taskId, status, task.assignee_agent_id, task.result, stagePayload);
    recordEvent({ taskId, type: 'enter', stage, source, note: stage === '需求登记' ? '等人点“开始”' : next ? '等人在卡片上点“通过”' : '等人确认发布' });
    return '';
  }

  // 下面是要执行的两个方式
  let agent: any = null;
  let waiting = '';
  if (options.assigneeAgentId) {
    agent = db.prepare('SELECT id,name FROM agents WHERE id=?').get(options.assigneeAgentId);
    if (!agent) throw new Error('Assignee agent not found');
  } else if (options.assigneeAgentId === undefined) {
    const owner = stageOwner(payload.teamId, rule?.roleId || '');
    agent = owner.agent;
    waiting = owner.reason;
  }

  if (agent) {
    if (suspended) {
      // 解除挂起时要重新排队，所以把挂起前的状态记成“待执行”
      writeTask(taskId, 'cancelled', agent.id, task.result, { ...stagePayload, statusBeforeSuspend: 'assigned' });
      recordEvent({ taskId, type: 'enter', stage, source, agent: { id: agent.id, name: agent.name }, note: '需求处于挂起中，解除挂起后执行' });
      return '';
    }
    writeTask(taskId, 'assigned', agent.id, null, { ...payload, stage });
    recordEvent({ taskId, type: 'enter', stage, source, agent: { id: agent.id, name: agent.name } });
    return '';
  }

  // 没有人接手：停在这个阶段等人指派
  writeTask(taskId, suspended ? 'cancelled' : 'pending', null, task.result, stagePayload);
  recordEvent({ taskId, type: 'enter', stage, source, note: options.assigneeAgentId === '' ? '没有指派负责人，等人处理' : waiting });
  return options.assigneeAgentId === '' ? '' : waiting;
}
