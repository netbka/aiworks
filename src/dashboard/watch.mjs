// Watch (the Now and Board screens): what is being made right now, what is not moving and why, and how much is left,
// for someone who only looks. It answers no question of the owner's and offers no action: every step links to its own
// screen, where the existing controls are. Built from the readers /api/state already uses, so the page and
// GET /api/v2/watch say the same. Allowlisted fields only: codes, counts, times, identifiers and sentences the
// supervisor or the dashboard wrote, as on Home. Unknown stays unknown: a time or an estimate nothing recorded is null.
import { busyOnCommand } from './copy.mjs';
import { goalTitle, sameProject, stepTitle } from './views.mjs';

/** A running AI worker with no sign of progress for this long is possibly stuck (the page's own 15 minutes). */
export const STUCK_MS = 15 * 60_000;
/** A worker with no sign of life this long after it was scheduled has not started. */
const NOT_STARTED_MS = 5 * 60_000;
/** An estimate needs this many finished steps with recorded run times. */
const ESTIMATE_BASIS = 2;

const OPEN = new Set(['registered', 'paused']);
const DROPPED = new Set(['cancelled', 'abandoned']);
// Waits AIWorks settles within a turn or by the plan's own order: a step in line, never a step that is not moving.
const ROUTINE = new Set(['dependency', 'campaign-fanout', 'host-capacity', 'host-pressure', 'gate-slot', 'publishing', 'launch-turn', 'ready', 'running']);
const WAIT_KINDS = { 'provider-cooldown': 'limit', 'provider-concurrency': 'limit', owner: 'asks', 'retry-backoff': 'retry', integration: 'merge' };
const time = (value) => Number.isFinite(value) && value > 0 ? value : null;
const parsed = (value) => typeof value === 'string' ? time(Date.parse(value)) : time(value);

/**
 * What a running AI worker shows: null while it works normally, or { minutes, started } when it is possibly stuck
 * (`started` false: it never showed a sign of life). The same rule as the page's verdict on a step's own screen.
 */
function stuckOf(agent, now) {
  const last = time(agent.progress?.lastActivityAt) ?? time(agent.outputAt);
  if (last !== null) {
    if (now - last < STUCK_MS || busyOnCommand(agent, now) !== null) return null;
    return { minutes: Math.floor((now - last) / 60_000), started: true, since: last };
  }
  if (agent.heartbeatState === 'recent' || !time(agent.startedAt) || now - agent.startedAt < NOT_STARTED_MS) return null;
  return { minutes: Math.floor((now - agent.startedAt) / 60_000), started: false, since: agent.startedAt };
}

/** Where a step stands for someone watching: one word per step, the Board's column and the Now list's reason. */
function stageOf(task, agent, asks) {
  if (task.state === 'done') return 'done';
  if (DROPPED.has(task.state)) return 'dropped';
  if (asks) return 'asks';
  if (task.blocked) return task.stopped?.kind === 'owner-decision' || task.stopped?.key === 'needs-decision' ? 'asks' : 'stopped';
  if (agent) return agent.role === 'Verifier' ? 'checking' : 'building';
  const code = task.wait?.code ?? null;
  if (code === 'paused') return 'paused';
  if (code && !ROUTINE.has(code)) return WAIT_KINDS[code] === 'asks' ? 'asks' : 'waiting';
  if (task.state === 'implementing') return 'building';
  return ['implemented', 'verifying', 'verified'].includes(task.state) ? 'checking' : 'planned';
}

/** How long a step's finished runs took together, or null when none recorded both its start and its end. */
function workedMs(task) {
  const runs = (task.history?.attempts ?? []).filter((attempt) => time(attempt.startedAt) && time(attempt.endedAt) && attempt.endedAt >= attempt.startedAt);
  return runs.length ? runs.reduce((sum, attempt) => sum + (attempt.endedAt - attempt.startedAt), 0) : null;
}

/** How many unfinished steps of the goal wait, directly or through others, for this one. */
function holdsUp(tasks, taskId) {
  const waiting = new Set([taskId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const task of tasks) {
      if (waiting.has(task.id) || task.state === 'done' || DROPPED.has(task.state)) continue;
      if ((task.dependsOn ?? []).some((dep) => waiting.has(dep))) { waiting.add(task.id); grew = true; }
    }
  }
  return waiting.size - 1;
}

/**
 * Watch (GET /api/v2/watch). `home` is the Home data of the same read (homeView), so a goal has the same title, state
 * and strip on both screens; each goal here adds what is left, an estimate and who is on it.
 *
 * stalls: steps that are not moving, the ones only a person can move first: { kind, project, goal, step, link, text,
 *         next, since, until, minutes, running, holds }. `kind` is stuck, stopped, asks, limit, merge, retry, waiting or
 *         paused (a paused goal is one line, never one per step).
 * steps:  every step of every running or paused goal with its `stage`, for the Board.
 */
export function watchView({ supervisor, owner, projects, home, now = Date.now() }) {
  if (!supervisor?.available || !home?.available) return { available: false, stopped: null, counts: null, stalls: [], goals: [], steps: [], landed: null };
  const rows = projects?.projects ?? [];
  const nameOf = (project) => rows.find((row) => sameProject(row.repository, project) || sameProject(row.id, project))?.name ?? project ?? null;
  const campaigns = new Map([...(supervisor.campaigns ?? []), ...(supervisor.local ?? [])].map((c) => [c.id, c]));
  const actions = (owner?.items ?? []).filter((item) => !item.system);
  const stalls = [], steps = [], extras = new Map();
  for (const goal of (supervisor.goals ?? []).filter((item) => OPEN.has(item.control))) {
    const c = campaigns.get(goal.id);
    if (!c) continue;
    const tasks = c.tasks ?? [], agents = c.agents ?? [];
    const project = c.projectName !== undefined ? c.projectName ?? null : nameOf(goal.project);
    const route = c.projectName !== undefined ? c.project ?? null : c.repository ?? goal.project ?? null;
    const title = goalTitle(c), paused = goal.control === 'paused';
    const mine = actions.filter((item) => item.campaignId === goal.id || item.local?.campaignId === goal.id);
    const asked = new Map(mine.map((item) => [item.taskId ?? item.local?.taskId, item]).filter(([taskId]) => taskId));
    const link = (task) => route ? { project: route, goal: goal.id, step: task?.id ?? null } : null;
    const own = [];
    let who = null;
    for (const task of tasks) {
      const agent = agents.find((item) => item.taskId === task.id) ?? null;
      const stage = stageOf(task, agent, asked.has(task.id));
      if (stage === 'dropped') continue;
      const stuck = agent ? stuckOf(agent, now) : null;
      const running = agent ? { role: agent.role ?? null, executor: agent.executor ?? null, startedAt: time(agent.startedAt),
        lastActivityAt: time(agent.progress?.lastActivityAt) ?? time(agent.outputAt) } : null;
      const ended = Math.max(0, ...(task.history?.attempts ?? []).map((attempt) => time(attempt.endedAt) ?? 0));
      const ready = Math.max(0, ...(task.dependsOn ?? []).map((dep) => time(tasks.find((item) => item.id === dep)?.verifiedAt) ?? 0));
      // Since when it has not moved: its last run's end, else when what it waited for was checked, else when it was asked.
      const since = stuck ? stuck.since : time(ended) ?? time(ready) ?? time(asked.get(task.id)?.at);
      const wait = task.wait && !ROUTINE.has(task.wait.code) ? task.wait : null;
      const step = { project, goal: title, step: stepTitle(task), link: link(task), stage,
        // The supervisor's own sentence for a step in line ("Waiting for … to finish") or stopped, shown on the Board.
        line: task.wait?.text ?? task.stopped?.title ?? null, running, stuck: stuck ? { minutes: stuck.minutes, started: stuck.started } : null,
        since: ['done', 'planned'].includes(stage) ? null : since, until: parsed(task.wait?.until),
        doneAt: stage === 'done' ? time(task.mergeReceipt?.mergedAt) ?? time(ended) : null };
      steps.push(step); own.push(step);
      if (running && !who) who = { step: step.step, ...running, stuck: step.stuck };
      if (paused) continue;
      const base = { project, goal: title, step: step.step, link: step.link, since, until: step.until, running, holds: holdsUp(tasks, task.id) };
      if (stuck) stalls.push({ ...base, kind: 'stuck', minutes: stuck.minutes, started: stuck.started, text: null, next: null });
      else if (stage === 'stopped') stalls.push({ ...base, kind: 'stopped', text: task.stopped?.title ?? null, next: task.stopped?.text ?? null });
      else if (stage === 'asks') stalls.push({ ...base, kind: 'asks', text: task.decision?.question ?? task.stopped?.title ?? asked.get(task.id)?.text ?? wait?.text ?? null,
        next: task.decision?.question ? null : task.stopped?.text ?? wait?.next ?? null });
      else if (stage === 'waiting') stalls.push({ ...base, kind: WAIT_KINDS[wait.code] ?? 'waiting', text: wait.text, next: wait.next });
    }
    // A paused goal is one line: nothing in it moves until someone resumes it.
    const open = tasks.filter((task) => task.state !== 'done' && !DROPPED.has(task.state));
    if (paused && open.length) stalls.push({ kind: 'paused', project, goal: title, step: null, link: link(null), text: open[0].wait?.code === 'paused' ? open[0].wait.text : null,
      next: open[0].wait?.code === 'paused' ? open[0].wait.next : null, since: time(goal.pausedAt), until: null, running: null, holds: open.length });
    // What is left, and how long steps like these took: the average of the goal's finished steps' own run times.
    const timed = tasks.filter((task) => task.state === 'done').map(workedMs).filter((value) => value !== null);
    const average = timed.length >= ESTIMATE_BASIS ? timed.reduce((sum, value) => sum + value, 0) / timed.length : null;
    // The goal's word for someone watching: what holds it first (a person, then a stop), else what moves, else what it waits out.
    const stages = new Set(own.map((step) => step.stage));
    const held = paused ? 'Paused' : stages.has('asks') ? 'Waiting for the owner' : stages.has('stopped') ? 'Stopped'
      : stages.has('building') || stages.has('checking') ? null : stages.has('waiting') ? 'Waiting' : null;
    extras.set(goal.id, { left: open.length, estimateMs: average !== null && open.length ? Math.round(average * open.length) : null, basis: timed.length, who, held });
  }
  // The ones only a person can move lead, then the possibly stuck, then what AIWorks waits out by itself.
  const ORDER = { asks: 0, stopped: 0, stuck: 1, paused: 2, limit: 3, retry: 3, merge: 3, waiting: 3 };
  stalls.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || (a.since ?? Infinity) - (b.since ?? Infinity));
  const count = (...stages) => steps.filter((step) => stages.includes(step.stage)).length;
  const total = steps.length, done = count('done');
  return { available: true,
    // AIWorks stopped on this computer: nothing is built or checked until it starts again (the header's Stopped).
    stopped: home.stopped === true,
    counts: { building: count('building'), checking: count('checking'), waiting: count('waiting', 'asks', 'stopped', 'paused'), asks: count('asks', 'stopped'),
      stuck: stalls.filter((stall) => stall.kind === 'stuck').length, left: total - done, total },
    stalls,
    goals: (home.goals ?? []).map((goal) => ({ ...goal, ...(extras.get(goal.link?.goal) ?? { left: null, estimateMs: null, basis: 0, who: null, held: null }) })),
    steps,
    landed: home.landed ?? { total: 0, entries: [] } };
}
