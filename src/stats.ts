// 需求流转的时效统计：每条需求在每个阶段停了多久，其中多少是智能体在执行、多少是在等人处理。数据来自流转记录（task_events）
import { db } from './database.js';
import { REQUIREMENT_STAGES } from './flow.js';

export interface StageSpan {
  stage: string;
  // 从进入这个阶段（或上一次执行结束）到执行结束的时间，累计
  executeMs: number;
  // 上一件事结束到人动手（点开始、通过或拖动）之间的时间
  waitMs: number;
  runs: number;
  failures: number;
  // 这个阶段之后又发生过别的流转；false 表示需求现在正停在这个阶段
  finished: boolean;
  // 还停在这个阶段时，从进入（或上一次执行结束）到现在的时间
  pendingMs: number;
}

export interface RunRecord {
  stage: string;
  agentName: string;
  status: string;
  ms: number;
}

export interface TaskTimeline {
  taskId: string;
  title: string;
  teamId: string;
  createdAt: string;
  doneAt: string | null;
  // 从登记到走完；还没走完的算到现在
  cycleMs: number;
  spans: StageSpan[];
  runs: RunRecord[];
}

interface EventRow {
  type: string;
  stage: string;
  agent_name: string;
  status: string;
  source: string;
  created_at: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
// 趋势最多显示这么多天
const TREND_DAYS = 90;
const average = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
const maximum = (values: number[]) => (values.length ? Math.max(...values) : 0);
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
function median(values: number[]) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const newSpan = (stage: string): StageSpan => ({ stage, executeMs: 0, waitMs: 0, runs: 0, failures: 0, finished: false, pendingMs: 0 });

// 一条需求的流转记录（按先后顺序）拆成各阶段的停留时间
export function analyzeTimeline(events: EventRow[], createdAt: string, nowMs: number): Omit<TaskTimeline, 'taskId' | 'title' | 'teamId'> {
  const spans: StageSpan[] = [];
  const runs: RunRecord[] = [];
  let current: StageSpan | null = null;
  let openedAt = 0;
  let lastRunAt: number | null = null;
  let doneAt: string | null = null;
  // 这个阶段之后的事是人触发的，前面的等待才算“等人处理”；规则自动流转的不算
  const close = (at: number, byHuman: boolean) => {
    if (!current) return;
    if (byHuman) current.waitMs += Math.max(0, at - (lastRunAt ?? openedAt));
    current.finished = true;
  };
  for (const event of events) {
    const at = Date.parse(event.created_at);
    if (event.type === 'enter') {
      close(at, event.source !== 'auto');
      current = newSpan(event.stage);
      spans.push(current);
      openedAt = at;
      lastRunAt = null;
    } else if (event.type === 'run') {
      // 没有进入记录的执行（比如早期数据）单独算一段
      if (!current || current.stage !== event.stage) {
        if (current) close(at, false);
        current = newSpan(event.stage);
        spans.push(current);
        openedAt = at;
        lastRunAt = null;
      }
      const ms = Math.max(0, at - (lastRunAt ?? openedAt));
      current.executeMs += ms;
      current.runs += 1;
      if (event.status !== 'completed') current.failures += 1;
      runs.push({ stage: event.stage, agentName: event.agent_name, status: event.status, ms });
      lastRunAt = at;
    } else if (event.type === 'done') {
      close(at, event.source !== 'auto');
      doneAt = event.created_at;
    }
  }
  if (current && !current.finished) current.pendingMs = Math.max(0, nowMs - (lastRunAt ?? openedAt));
  return { createdAt, doneAt, cycleMs: Math.max(0, (doneAt ? Date.parse(doneAt) : nowMs) - Date.parse(createdAt)), spans, runs };
}

// 本地日期，按天统计时用
export function dayKey(ms: number) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function teamIdOf(payload: string) {
  try {
    const teamId = (JSON.parse(payload || '{}') as { teamId?: unknown }).teamId;
    return typeof teamId === 'string' ? teamId : '';
  } catch {
    return '';
  }
}

// days 只看最近几天登记的需求（0 表示全部），teamId 只看某个团队的需求（空字符串表示全部团队）
export function timelinessReport(filter: { days: number; teamId: string; nowMs?: number }) {
  const nowMs = filter.nowMs ?? Date.now();
  const since = filter.days > 0 ? new Date(nowMs - filter.days * DAY_MS).toISOString() : '';
  const tasks = (db.prepare('SELECT id,title,payload,created_at FROM tasks').all() as Array<{ id: string; title: string; payload: string; created_at: string }>)
    .filter(task => (!since || task.created_at >= since) && (!filter.teamId || teamIdOf(task.payload) === filter.teamId));
  const events = db.prepare('SELECT task_id,type,stage,agent_name,status,source,created_at FROM task_events ORDER BY rowid').all() as Array<EventRow & { task_id: string }>;
  const eventsOf = new Map<string, EventRow[]>();
  for (const event of events) {
    const list = eventsOf.get(event.task_id) || [];
    list.push(event);
    eventsOf.set(event.task_id, list);
  }
  const timelines: TaskTimeline[] = [];
  for (const task of tasks) {
    const list = eventsOf.get(task.id);
    // 功能上线前登记的需求没有流转记录，算不出时效
    if (!list?.length) continue;
    const teamId = teamIdOf(task.payload);
    timelines.push({ taskId: task.id, title: task.title, teamId, ...analyzeTimeline(list, task.created_at, nowMs) });
  }

  const allSpans = timelines.flatMap(timeline => timeline.spans);
  // 表里按阶段的先后排列；出现了名单以外的阶段时排在后面
  const stageNames = [...REQUIREMENT_STAGES, ...new Set(allSpans.map(span => span.stage).filter(stage => !(REQUIREMENT_STAGES as readonly string[]).includes(stage)))];
  const stages = stageNames.map(stage => {
    const mine = allSpans.filter(span => span.stage === stage);
    const finished = mine.filter(span => span.finished);
    const executed = finished.filter(span => span.runs > 0);
    return {
      stage,
      visits: finished.length,
      ongoing: mine.filter(span => !span.finished).length,
      runs: sum(finished.map(span => span.runs)),
      failures: sum(finished.map(span => span.failures)),
      // 执行用时只在真正执行过的阶段里平均（不停留、只等人点的阶段是 0）
      avgExecuteMs: average(executed.map(span => span.executeMs)),
      maxExecuteMs: maximum(executed.map(span => span.executeMs)),
      avgWaitMs: average(finished.map(span => span.waitMs)),
      maxWaitMs: maximum(finished.map(span => span.waitMs)),
      totalExecuteMs: sum(finished.map(span => span.executeMs)),
      totalWaitMs: sum(finished.map(span => span.waitMs))
    };
  });

  const done = timelines.filter(timeline => timeline.doneAt);
  const finishedOf = (timeline: TaskTimeline) => timeline.spans.filter(span => span.finished);
  const executeOf = (timeline: TaskTimeline) => sum(finishedOf(timeline).map(span => span.executeMs));
  const waitOf = (timeline: TaskTimeline) => sum(finishedOf(timeline).map(span => span.waitMs));
  const cycles = done.map(timeline => timeline.cycleMs);
  const avgCycleMs = average(cycles);
  const avgExecuteMs = average(done.map(executeOf));
  const avgWaitMs = average(done.map(waitOf));
  const allRuns = timelines.flatMap(timeline => timeline.runs);
  const slowest = stages.filter(stage => stage.runs > 0).reduce<null | { stage: string; ms: number }>((best, stage) => (!best || stage.avgExecuteMs > best.ms ? { stage: stage.stage, ms: stage.avgExecuteMs } : best), null);
  const longestWait = stages.filter(stage => stage.avgWaitMs > 0).reduce<null | { stage: string; ms: number }>((best, stage) => (!best || stage.avgWaitMs > best.ms ? { stage: stage.stage, ms: stage.avgWaitMs } : best), null);

  // 按天统计：登记的条数、走完的条数、当天走完的需求的平均周期
  const buckets = new Map<string, { created: number; done: number; cycleSum: number }>();
  const bucketOf = (key: string) => {
    if (!buckets.has(key)) buckets.set(key, { created: 0, done: 0, cycleSum: 0 });
    return buckets.get(key)!;
  };
  for (const timeline of timelines) {
    bucketOf(dayKey(Date.parse(timeline.createdAt))).created += 1;
    if (timeline.doneAt) {
      const bucket = bucketOf(dayKey(Date.parse(timeline.doneAt)));
      bucket.done += 1;
      bucket.cycleSum += timeline.cycleMs;
    }
  }
  // 至少显示最近 7 天，最多显示最近 TREND_DAYS 天
  const oldest = new Date(Math.min(nowMs - 6 * DAY_MS, ...timelines.map(timeline => Date.parse(timeline.createdAt))));
  oldest.setHours(0, 0, 0, 0);
  const earliestAllowed = new Date(nowMs - (TREND_DAYS - 1) * DAY_MS);
  earliestAllowed.setHours(0, 0, 0, 0);
  const first = new Date(Math.max(oldest.getTime(), earliestAllowed.getTime()));
  const days: Array<{ date: string; created: number; done: number; avgCycleMs: number }> = [];
  for (const cursor = new Date(first); cursor.getTime() <= nowMs; cursor.setDate(cursor.getDate() + 1)) {
    const bucket = buckets.get(dayKey(cursor.getTime())) || { created: 0, done: 0, cycleSum: 0 };
    days.push({ date: dayKey(cursor.getTime()), created: bucket.created, done: bucket.done, avgCycleMs: bucket.done ? bucket.cycleSum / bucket.done : 0 });
  }

  const agentMap = new Map<string, { name: string; runs: number; failures: number; totalMs: number }>();
  for (const run of allRuns) {
    if (!run.agentName) continue;
    const agent = agentMap.get(run.agentName) || { name: run.agentName, runs: 0, failures: 0, totalMs: 0 };
    agent.runs += 1;
    agent.totalMs += run.ms;
    if (run.status !== 'completed') agent.failures += 1;
    agentMap.set(run.agentName, agent);
  }
  const agents = [...agentMap.values()].map(agent => ({ ...agent, avgMs: agent.runs ? agent.totalMs / agent.runs : 0 })).sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));

  const requirements = [...timelines].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100).map(timeline => ({
    taskId: timeline.taskId,
    title: timeline.title,
    teamId: timeline.teamId,
    createdAt: timeline.createdAt,
    doneAt: timeline.doneAt,
    cycleMs: timeline.cycleMs,
    currentStage: timeline.spans.at(-1)?.stage || '',
    spans: timeline.spans.map(span => ({ stage: span.stage, executeMs: span.executeMs, waitMs: span.waitMs, pendingMs: span.pendingMs, finished: span.finished }))
  }));

  return {
    generatedAt: new Date(nowMs).toISOString(),
    filter: { days: filter.days, teamId: filter.teamId },
    // 没有流转记录、算不出时效的需求条数
    untracked: tasks.length - timelines.length,
    summary: {
      tasks: timelines.length,
      done: done.length,
      ongoing: timelines.length - done.length,
      avgCycleMs,
      medianCycleMs: median(cycles),
      maxCycleMs: maximum(cycles),
      avgExecuteMs,
      avgWaitMs,
      executeShare: avgCycleMs ? avgExecuteMs / avgCycleMs : 0,
      waitShare: avgCycleMs ? avgWaitMs / avgCycleMs : 0,
      runs: allRuns.length,
      failures: allRuns.filter(run => run.status !== 'completed').length,
      slowestStage: slowest,
      longestWaitStage: longestWait
    },
    stages,
    agents,
    days,
    requirements
  };
}
