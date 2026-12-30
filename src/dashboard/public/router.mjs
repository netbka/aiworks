// Hash addresses of the owner workspace (docs/design/OWNER_WORKSPACE.md §3.2). Pure functions with no DOM access, so
// the page and Node tests import the same module. The address is the state: reload, Back, Forward and bookmarks work.

/** The global destinations, in navigation order. Home leads (OWNER_UI_V2 section 2, WP1); Now is where one only looks. */
export const GLOBAL = ['home', 'now', 'projects', 'settings'];
/**
 * The project tabs, in order (OWNER_UI_V2 section 2); they fit at 320px. Releases is shown only for a project with a
 * configured release, but its address always opens.
 */
export const TABS = ['overview', 'plan', 'review', 'releases', 'knowledge'];
/** The project tabs before Owner UI v2 navigation, redirected once to the tab their content moved to. */
export const LEGACY_TABS = Object.freeze({ now: 'overview', work: 'overview', cost: 'overview', results: 'review' });

/** Today's single-word addresses, redirected once to where their content lives now (§9). */
export const LEGACY = Object.freeze({ overview: '#/projects', roadmap: '#/settings/diagnostics', work: '#/settings/diagnostics',
  agents: '#/projects', messages: '#/chats', activity: '#/settings/diagnostics' });

const PROJECTS = Object.freeze({ screen: 'projects' });
const HOME = Object.freeze({ screen: 'home' });
const decode = (part) => { try { return decodeURIComponent(part); } catch { return null; } };
// A project is a GitHub `owner/repo`, or the opaque ID a project connection assigns (#7). Never a filesystem path.
const projectId = (value) => typeof value === 'string' && /^(?:[\w.-]+\/[\w.-]+|[\w-]{1,64})$/.test(value) && !/(?:^|\/)\.{1,2}(?:\/|$)/.test(value) ? value : null;
// Work, step and plan names: the identifiers the supervisor and declarations use.
const name = (value) => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value) && !/^\.{1,2}$/.test(value) ? value : null;

/** The route an address names, or null when it names nothing. */
function parse(hash) {
  if (typeof hash !== 'string') return null;
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw.startsWith('/')) return null;
  const parts = raw.slice(1).split('/').map(decode);
  if (parts.some((part) => part === null || part === '')) return null;
  const [first, ...rest] = parts;
  if (first === 'home') return rest.length ? null : HOME;
  // Now and its Board (watch.mjs): what is moving, what is not and how much is left, with nothing to press.
  if (first === 'now') return rest.length ? null : { screen: 'watch' };
  if (first === 'board') return rest.length ? null : { screen: 'board' };
  if (first === 'projects') return !rest.length ? PROJECTS : rest.length === 1 && rest[0] === 'add' ? { screen: 'add-project' } : null;
  // The old Needs you address opens Home, where what waits for the owner is now answered.
  if (first === 'needs') return rest.length ? null : HOME;
  // Chats with AIWorks: the list, and one chat by the id of its first message.
  if (first === 'chats') return !rest.length ? { screen: 'chats' } : rest.length === 1 && /^[1-9]\d{0,8}$/.test(rest[0]) ? { screen: 'chats', chat: Number(rest[0]) } : null;
  // The local work list (UI20): the list, one item by its number, and the imported issues' preview.
  if (first === 'worklist') {
    if (!rest.length) return { screen: 'worklist' };
    if (rest.length !== 1) return null;
    if (rest[0] === 'import') return { screen: 'worklist-import' };
    return /^[1-9]\d{0,8}$/.test(rest[0]) ? { screen: 'worklist-item', number: Number(rest[0]) } : null;
  }
  if (first === 'settings') {
    if (!rest.length) return { screen: 'settings' };
    // Messages moved to Chats; the old address still opens them.
    if (rest.length === 1 && rest[0] === 'messages') return { screen: 'chats' };
    return rest.length === 1 && ['diagnostics', 'accounts', 'version', 'instructions', 'connections', 'portal', 'alerts', 'usage', 'itself'].includes(rest[0]) ? { screen: 'settings', section: rest[0] } : null;
  }
  if (first !== 'p' || !rest.length) return null;
  const project = projectId(rest[0]), tail = rest.slice(1);
  if (!project) return null;
  if (!tail.length) return { screen: 'project', project, tab: 'overview' };
  if (tail.length === 1 && tail[0] === 'review') return { screen: 'project', project, tab: 'review' };
  if (tail.length === 1 && Object.hasOwn(LEGACY_TABS, tail[0])) return { screen: 'project', project, tab: LEGACY_TABS[tail[0]] };
  if (tail.length === 1 && tail[0] === 'start') return { screen: 'start', project };
  if (tail.length === 1 && tail[0] === 'settings') return { screen: 'project-settings', project };
  if (tail.length === 1 && tail[0] === 'knowledge') return { screen: 'knowledge', project };
  if (tail.length === 1 && tail[0] === 'releases') return { screen: 'releases', project };
  if (tail.length === 1 && tail[0] === 'plan') return { screen: 'plan', project };
  if (tail.length === 2 && tail[0] === 'review' && name(tail[1])) return { screen: 'review', project, plan: tail[1] };
  if (tail.length === 3 && tail[0] === 'step' && name(tail[1]) && name(tail[2])) return { screen: 'step', project, work: tail[1], step: tail[2] };
  // One goal in its project (HOME_V2 2.2): Home's goal links open exactly this goal.
  if (tail.length === 2 && tail[0] === 'goal' && name(tail[1])) return { screen: 'goal', project, work: tail[1] };
  return null;
}

/** The address of a route; the inverse of parsing for every valid route. */
export function formatRoute(route) {
  const p = (value) => encodeURIComponent(value);
  switch (route?.screen) {
    case 'home': return '#/home';
    case 'watch': return '#/now';
    case 'board': return '#/board';
    case 'chats': return route.chat ? `#/chats/${route.chat}` : '#/chats';
    case 'worklist': return '#/worklist';
    case 'worklist-import': return '#/worklist/import';
    case 'worklist-item': return `#/worklist/${route.number}`;
    case 'add-project': return '#/projects/add';
    case 'settings': return route.section ? `#/settings/${route.section}` : '#/settings';
    case 'project': return `#/p/${p(route.project)}${(LEGACY_TABS[route.tab] ?? route.tab) === 'review' ? '/review' : ''}`;
    case 'start': return `#/p/${p(route.project)}/start`;
    case 'project-settings': return `#/p/${p(route.project)}/settings`;
    case 'knowledge': return `#/p/${p(route.project)}/knowledge`;
    case 'releases': return `#/p/${p(route.project)}/releases`;
    case 'plan': return `#/p/${p(route.project)}/plan`;
    case 'review': return `#/p/${p(route.project)}/review/${p(route.plan)}`;
    case 'step': return `#/p/${p(route.project)}/step/${p(route.work)}/${p(route.step)}`;
    case 'goal': return `#/p/${p(route.project)}/goal/${p(route.work)}`;
    default: return '#/projects';
  }
}

/**
 * What the page shows for an address. `replace` is true when the address in the bar should be rewritten once, with
 * history.replaceState: an empty hash or an unknown address (both open Home), a legacy view name (its view's new home),
 * or a valid address written in a non-canonical form.
 */
export function resolveRoute(hash) {
  const raw = typeof hash === 'string' ? hash.replace(/^#/, '') : '';
  if (Object.hasOwn(LEGACY, raw)) {
    const address = LEGACY[raw];
    return { route: parse(address), address, replace: true, legacy: raw };
  }
  const route = parse(raw ? `#${raw}` : '') ?? HOME, address = formatRoute(route);
  return { route, address, replace: `#${raw}` !== address, legacy: null };
}

/** The route's global destination, for aria-current in the global bar. Project screens belong to Projects; the work list to Settings; Chats has its own link. */
export const globalOf = (route) => ['home', 'settings', 'chats'].includes(route.screen) ? route.screen : ['watch', 'board'].includes(route.screen) ? 'now'
  : route.screen.startsWith('worklist') ? 'settings' : 'projects';
/**
 * The project tab a route belongs to, or null. Start work and a plan's review belong to Plan; a step and Project settings
 * to Overview, whose details hold running work (the page moves a step with a result to review to Review).
 */
export const tabOf = (route) => route.screen === 'project' ? LEGACY_TABS[route.tab] ?? route.tab
  : ['plan', 'start', 'review'].includes(route.screen) ? 'plan' : ['knowledge', 'releases'].includes(route.screen) ? route.screen
    : ['step', 'goal', 'project-settings'].includes(route.screen) ? 'overview' : null;
/** The route each project tab opens. */
export const tabRoute = (project, tab) => ['overview', 'review'].includes(tab) ? { screen: 'project', project, tab } : { screen: tab, project };

/** Draft keys ("<address> <name>") by the key they were kept under before their address moved: Messages became Chats. */
export const MOVED_DRAFTS = Object.freeze({ '#/chats message': '#/settings/messages message' });
/**
 * Every kept draft, with an unsent one left under a moved address taken up by its new key (aiworks#39), or null when
 * nothing changes. A draft already kept at the new key is newer and wins; the old key then stays until the new key is
 * written (typed, sent or cleared), which drops it too, so the old text can never come back.
 */
export function adoptDrafts(all) {
  let next = null;
  for (const [key, old] of Object.entries(MOVED_DRAFTS)) {
    if (Object.hasOwn(all, key) || typeof all[old] !== 'string' || !all[old]) continue;
    next ??= { ...all };
    next[key] = all[old];
    delete next[old];
  }
  return next;
}
