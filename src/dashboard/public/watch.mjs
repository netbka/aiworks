// The Now and Board screens: what is being made, what is not moving and why, and how much is left, for someone who only
// looks. Both only arrange the Watch data they are given (src/dashboard/watch.mjs); neither offers an action: a step and
// a goal link to their own screens, where the controls are. Every word of the data goes in as a text child, never as
// markup and never into an attribute that is read as an address. Nothing here reads the page, so a test can build it
// with a stand-in for `el`.

const TONES = { done: 'merged', now: 'building', asks: 'you', todo: 'todo', dropped: 'waiting' };
const PILLS = { 'Asks you': 'attention', 'Waiting for the owner': 'attention', Stopped: 'stale', Building: 'in_progress', Checking: 'review',
  Queued: 'pending', Waiting: 'pending', Paused: 'pending' };
const STALL_TONES = { stuck: 'stale', stopped: 'stale', asks: 'attention', paused: 'pending', limit: 'pending', merge: 'pending', retry: 'pending', waiting: 'pending' };
const STALL_LABELS = { stopped: 'Stopped', asks: 'Waiting for the owner', paused: 'Paused', limit: 'Waiting · usage limit', merge: 'Waiting · merge',
  retry: 'Waiting · retry', waiting: 'Waiting' };
const LANDED_SHOWN = 5;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const sentence = (text) => !text ? '' : /[.!?…]$/.test(text) ? text : `${text}.`;

/** "48 min", "3 h 48 min", "2 days": how long something has lasted. */
export function duration(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  return `${Math.floor(minutes / 1440)} days`;
}

/** An estimate in round words, never to the minute: "about 40 min", "about 2.5 h". */
export function roughly(ms) {
  const minutes = ms / 60_000;
  if (minutes < 55) return `about ${Math.max(10, Math.round(minutes / 10) * 10)} min`;
  return `about ${Math.round(minutes / 30) / 2} h`;
}

/** The label of a step that is not moving: its kind, or for how long a running AI worker has shown nothing. */
export const stallLabel = (stall) => stall.kind === 'stuck'
  ? stall.started === false ? `Not started for ${stall.minutes} min` : `No progress for ${stall.minutes} min`
  : STALL_LABELS[stall.kind] ?? 'Waiting';

/** The one grey line under the heading: what moves, what does not, and how much is left. */
export function watchSummary(counts, stopped = false) {
  if (!counts) return '';
  const moving = counts.building + counts.checking;
  return [stopped ? 'AIWorks is stopped on this computer: nothing is built or checked until it starts again.'
    : moving ? `${plural(counts.building, 'step')} being built, ${counts.checking} being checked.` : 'Nothing is being built or checked right now.',
  counts.waiting ? `${plural(counts.waiting, 'step')} ${counts.waiting === 1 ? 'is' : 'are'} not moving${counts.asks ? `, ${counts.asks} of them until a person acts` : ''}.` : null,
  counts.stuck ? `${plural(counts.stuck, 'AI worker')} ${counts.stuck === 1 ? 'has' : 'have'} shown no progress for a while.` : null,
  counts.total ? `${counts.left} of ${plural(counts.total, 'step')} left.` : null].filter(Boolean).join(' ');
}

/** The two views of the same data, as links: each has its own address. */
function views(current, h) {
  const item = (key, text) => h.el('a', { href: h.address.view(key), class: `watch-view${key === current ? ' active' : ''}`, 'aria-current': key === current ? 'page' : null }, text);
  return h.el('nav', { class: 'watch-views', 'aria-label': 'View' }, item('watch', 'List'), item('board', 'Board'));
}

/** Who is on a step: "Builder (Claude) · running 20 min". */
const whoLine = (running, h) => running ? [`${h.roleName(running.role)} (${h.provider(running.executor)})`,
  running.startedAt ? `running ${duration(h.now() - running.startedAt)}` : null].filter(Boolean).join(' · ') : null;

/**
 * Now: the summary, what is not moving, the goals in progress and what landed.
 * @param data  the Watch data (stopped, counts, stalls, goals, landed) plus `showAll` and `onShowAll` for the landed list
 * @param h     { el, timeAgo, clock, clockTimes, roleName, provider, now, address: { view, goal, step } }
 */
export function nowBlocks(data, h) {
  const { el } = h;
  const stalls = data.stalls ?? [], goals = data.goals ?? [], landed = data.landed ?? { total: 0, entries: [] };
  const out = [el('div', { class: 'watch-top' }, el('p', { class: 'home-summary' }, watchSummary(data.counts, data.stopped === true)), views('watch', h))];

  out.push(el('section', { class: 'home-block', 'aria-labelledby': 'watch-stalls' },
    el('h2', { id: 'watch-stalls' }, 'Not moving right now'),
    stalls.length ? el('ul', { class: 'watch-stalls' }, ...stalls.map((stall) => {
      const to = stall.step ? h.address.step(stall.link) : h.address.goal(stall.link), name = stall.step ?? stall.goal;
      const lasted = stall.kind === 'stuck' && stall.running?.startedAt ? `Running ${duration(h.now() - stall.running.startedAt)}`
        : stall.since ? `${stall.kind === 'paused' ? 'Paused' : 'Not moving'} for ${duration(h.now() - stall.since)}` : null;
      // A possibly stuck run says who is on it and when it last showed progress; every other reason is the supervisor's own sentence.
      const reason = stall.kind === 'stuck'
        ? [stall.running?.role ? `${h.roleName(stall.running.role)} (${h.provider(stall.running.executor)}) is on it.` : 'An AI worker is on it.', stall.started === false ? 'It has shown no sign of life since it was scheduled.'
          : stall.running?.lastActivityAt ? `Last sign of progress at ${h.clock(stall.running.lastActivityAt)}.` : null].filter(Boolean).join(' ')
        : [sentence(h.clockTimes(stall.text)), stall.next && !/^None\b/.test(stall.next) ? sentence(h.clockTimes(stall.next)) : null].filter(Boolean).join(' ');
      const holds = stall.kind === 'paused' ? `${plural(stall.holds, 'step')} of this goal ${stall.holds === 1 ? 'waits' : 'wait'}` : stall.holds ? `Holds up ${plural(stall.holds, 'step')}` : null;
      return el('li', { class: 'watch-stall' },
        el('div', { class: 'watch-stall-top' }, el('span', { class: `badge ${STALL_TONES[stall.kind] ?? 'pending'}` }, stallLabel(stall)),
          lasted ? el('span', { class: 'home-note number' }, lasted) : null),
        to ? el('a', { class: 'home-goal-title', href: to }, name) : el('span', { class: 'home-goal-title' }, name),
        el('div', { class: 'home-note' }, [stall.project, stall.step ? stall.goal : null].filter(Boolean).join(' · ')),
        reason ? el('p', { class: 'watch-reason' }, reason) : null,
        holds ? el('div', { class: 'home-note' }, holds) : null);
    })) : el('p', { class: 'home-note' }, data.stopped === true ? 'Nothing moves while AIWorks is stopped.' : 'Nothing is held up: every step that can move is moving.')));

  if (goals.length) out.push(el('section', { class: 'home-block', 'aria-labelledby': 'watch-goals' },
    el('h2', { id: 'watch-goals' }, 'In progress'),
    el('ul', { class: 'home-goals' }, ...goals.map((goal) => {
      // Home speaks to the owner ("Asks you"); someone watching reads who the goal waits for.
      const shown = goal.total - goal.dropped, to = h.address.goal(goal.link), state = goal.held ?? (goal.state === 'Asks you' ? 'Waiting for the owner' : goal.state);
      const doing = goal.now === 'Waiting for your answer' ? 'Waiting for the owner’s answer' : goal.now;
      const who = goal.who ? whoLine(goal.who, h) : null;
      const left = goal.left === null || goal.left === undefined ? null : goal.left === 0 ? 'all steps done' : `${goal.left} left`;
      // An estimate only where the goal's own finished steps give one; otherwise the count of steps left is all that is known.
      const estimate = goal.estimateMs ? `${roughly(goal.estimateMs)} of work left, by its ${plural(goal.basis, 'finished step')}` : null;
      return el('li', { class: 'home-goal' },
        el('div', { class: 'home-goal-top' },
          el('div', { class: 'watch-goal-name' }, goal.project ? el('span', { class: 'home-note' }, goal.project) : null,
            to ? el('a', { class: 'home-goal-title', href: to }, goal.title) : el('span', { class: 'home-goal-title' }, goal.title)),
          el('span', { class: `badge ${PILLS[state] ?? 'pending'}` }, state)),
        doing || who ? el('div', { class: 'home-now' }, [doing, who].filter(Boolean).join(' · ')) : null,
        shown > 0 ? el('div', { class: 'home-progress-row' },
          el('div', { class: 'step-strip', role: 'img', 'aria-label': `${goal.done} of ${shown} steps done` },
            ...goal.segments.filter((segment) => segment !== 'dropped').map((segment) => el('span', { class: `step-seg ${TONES[segment] ?? 'todo'}` }))),
          el('span', { class: 'home-note number' }, [`${goal.done} of ${shown} done`, left, estimate].filter(Boolean).join(' · '))) : null);
    }))));

  if (landed.entries.length) {
    const rows = data.showAll ? landed.entries : landed.entries.slice(0, LANDED_SHOWN);
    out.push(el('section', { class: 'home-block', 'aria-labelledby': 'watch-landed' },
      el('div', { class: 'home-head' }, el('h2', { id: 'watch-landed' }, 'Landed since yesterday'),
        landed.entries.length > LANDED_SHOWN && data.onShowAll ? el('button', { class: 'home-all', type: 'button', onclick: data.onShowAll },
          data.showAll ? 'Fewer' : `All ${landed.entries.length}`) : null),
      landed.total > landed.entries.length ? el('p', { class: 'home-note' }, `Showing the latest ${rows.length} of ${landed.total} changes.`) : null,
      el('ul', { class: 'home-lines home-landed' }, ...rows.map((entry) => el('li', {},
        el('span', { class: 'home-check', 'aria-hidden': 'true' }, '✓'),
        el('span', { class: 'home-landed-title' }, entry.title),
        el('span', { class: 'home-note' }, [entry.project, h.timeAgo(entry.at)].filter(Boolean).join(' · ')))))));
  }
  return out;
}

/** The Board's columns, left to right: a step moves through them by itself. Planned and Done open on request. */
export const BOARD_COLUMNS = Object.freeze([
  { key: 'planned', name: 'Planned', stages: ['planned'], folds: true, tone: 'pending' },
  { key: 'building', name: 'Building', stages: ['building'], folds: false, tone: 'in_progress' },
  { key: 'checking', name: 'Checking', stages: ['checking'], folds: false, tone: 'review' },
  { key: 'held', name: 'Not moving', stages: ['asks', 'stopped', 'waiting', 'paused'], folds: false, tone: 'attention' },
  { key: 'done', name: 'Done', stages: ['done'], folds: true, tone: 'done' }]);
const CARD_WARNINGS = { asks: ['attention', 'Waiting for the owner'], stopped: ['stale', 'Stopped'], paused: ['pending', 'Paused'] };

/**
 * Board: every step of every running or paused goal in the column of its stage. Nothing is dragged: a column only
 * shows where its steps are. A column with no steps is a narrow strip; Planned and Done are strips until opened.
 * @param data  the Watch data (stopped, counts, steps) plus `open` (a Set of opened column keys) and `onToggle(key)`
 * @param h     as for nowBlocks
 */
export function boardBlocks(data, h) {
  const { el } = h;
  const steps = data.steps ?? [], open = data.open ?? new Set();
  const out = [el('div', { class: 'watch-top' }, el('p', { class: 'home-summary' }, watchSummary(data.counts, data.stopped === true)), views('board', h))];
  out.push(el('div', { class: 'watch-board' }, ...BOARD_COLUMNS.map((column) => {
    const mine = steps.filter((step) => column.stages.includes(step.stage));
    const count = el('span', { class: `badge ${mine.length ? column.tone : 'pending'} number` }, String(mine.length));
    // An empty column takes no room; a long one (Planned, Done) opens only when asked.
    if (!mine.length) return el('section', { class: 'watch-col folded', 'aria-label': `${column.name}: no steps` }, el('div', { class: 'watch-fold' }, count, el('span', { class: 'watch-fold-name' }, column.name)));
    if (column.folds && !open.has(column.key)) return el('section', { class: 'watch-col folded', 'aria-label': column.name },
      el('button', { class: 'watch-fold', type: 'button', 'aria-expanded': 'false', onclick: () => data.onToggle?.(column.key) }, count,
        el('span', { class: 'watch-fold-name' }, column.name), el('span', { class: 'watch-fold-act' }, 'Show')));
    return el('section', { class: 'watch-col', 'aria-labelledby': `watch-col-${column.key}` },
      el('div', { class: 'watch-col-head' }, el('h2', { id: `watch-col-${column.key}` }, column.name), count,
        column.folds ? el('button', { class: 'home-all', type: 'button', 'aria-expanded': 'true', onclick: () => data.onToggle?.(column.key) }, 'Hide') : null),
      el('ul', { class: 'watch-cards' }, ...mine.map((step) => {
        const to = h.address.step(step.link);
        const warning = step.stuck ? ['stale', stallLabel({ kind: 'stuck', ...step.stuck })] : CARD_WARNINGS[step.stage] ?? null;
        const line = step.running ? whoLine(step.running, h) : step.stage === 'done' || !step.line ? null : sentence(h.clockTimes(step.line));
        const when = step.stage === 'done' ? step.doneAt ? `Done ${h.clock(step.doneAt)}` : null
          : !step.running && step.since ? `Not moving for ${duration(h.now() - step.since)}` : null;
        return el('li', { class: 'watch-card' },
          to ? el('a', { class: 'home-goal-title', href: to }, step.step) : el('span', { class: 'home-goal-title' }, step.step),
          el('div', { class: 'home-note' }, [step.project, step.goal].filter(Boolean).join(' · ')),
          warning ? el('div', {}, el('span', { class: `badge ${warning[0]}` }, warning[1])) : null,
          line ? el('p', { class: 'watch-reason' }, line) : null,
          when ? el('div', { class: 'home-note number' }, when) : null);
      })));
  })));
  out.push(el('p', { class: 'home-note' }, 'Steps move from left to right by themselves. The board only shows where they are; to act on a step, open it.'));
  return out;
}
