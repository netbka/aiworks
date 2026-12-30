const labels = { pauseProject: 'Pause', resumeProject: 'Resume', retry: 'Retry a failed step' };
const endpoint = '/api/v2/portal';

// Keep partially filled forms in the DOM only, never in history or persisted drafts.
export function showPortal(content, { el, panel, post }) {
  const current = content.querySelector('[data-portal]');
  if (current) {
    if (current.querySelector('[data-connection]')) fetch(endpoint + '/connection').then(r => r.json())
      .then(value => display(current, value)).catch(() => display(current, { status: 'unknown' }));
    return;
  }
  const root = el('div', { class: 'portal-settings', 'data-portal': '' });
  content.replaceChildren(root);
  const note = el('p', { role: 'status', class: 'portal-note' });
  const cards = el('div', { class: 'portal-cards' });
  root.append(note, cards);
  const input = (name, placeholder, attributes) => el('input', { type: 'text', name, placeholder, required: true, autocomplete: 'off', ...attributes });
  const field = (label, control) => el('label', { class: 'field' }, el('strong', {}, label), control);
  const choice = (name, options) => el('select', { name, required: true },
    ...options.map(([value, label]) => el('option', { value }, label)));
  const hint = text => el('p', { class: 'subtext' }, text);
  const farms = portal => el('a', { href: portal + '/app/#farms', target: '_blank', rel: 'noopener noreferrer' }, 'Open Farms ↗');
  const button = (label, action, style = 'secondary') => el('button', { type: 'button', class: 'button ' + style, onclick: action }, label);
  let busy = false, revision = null;
  async function request(action, args = {}) {
    if (busy) return;
    busy = true;
    cards.inert = true;
    note.textContent = action === 'status' ? 'Reading local settings…' : 'Saving…';
    try {
      const view = await post(endpoint, { action, revision, ...args });
      if (!root.isConnected) return;
      revision = view.link.revision;
      draw(view);
      note.textContent = action === 'status' ? '' : action === 'revoke' ? 'Local key disabled. Revoke the farm in Portal too.' :
        action === 'unshare' ? 'Removed here. If offline, revoke access in Portal immediately.' : 'Saved on this computer.';
    } catch (error) {
      note.textContent = error.known ? error.message : 'Could not check the connection. Refresh before trying again.';
      note.append(' ', button('Refresh', () => request('status')));
    } finally { busy = false; cards.inert = false; }
  }
  function form(label, submit, ...children) {
    return el('form', { class: 'start-form', autocomplete: 'off', onsubmit: event => {
      event.preventDefault();
      submit(Object.fromEntries(new FormData(event.currentTarget)));
    } }, ...children, el('button', { class: 'button primary', type: 'submit' }, label));
  }

  function draw({ pinned, link, connection, choices }) {
    cards.replaceChildren();
    cards.append(el('details', { class: 'panel' }, el('summary', {}, 'How to connect a farm and share projects'),
      el('div', { class: 'panel-body' }, el('ol', { class: 'portal-body' },
        el('li', {}, 'In the portal, select your company. Go to Farms → Add farm → Copy command. Keep this one-time code private.'),
        el('li', {}, 'On the farm computer, open AIWorks → Settings → AIWorks Portal. Check the portal address, paste the whole command, name the farm and choose Pair farm. No terminal is needed.'),
        el('li', {}, 'Back in Farms, choose Check connection. If the name matches, type it and choose Approve. On the farm computer, check the address and farm ID, tick the box and choose Approve and connect.'),
        el('li', {}, 'When you see Connected, choose Share a project here. Select a project, its public name and what to show. Until then, the portal shows the farm without its projects.'),
        el('li', {}, 'To give a colleague access, go to People → Project access in the portal. Choose View only or Manage for each project. For control, also allow each command here with the Person ID from People.')),
      hint('Use a new code on each additional computer. No public IP or port forwarding is needed.'))));
    if (!link.farmId) {
      const code = input('code', 'XXXX-XXXX-XXXX-XXXX', { type: 'password', autocomplete: 'one-time-code', maxlength: 512 });
      cards.append(panel('Connect this farm', '1. In the correct company, open Farms and choose Add farm. You will own this farm.', form('Pair farm', data => {
        const match = /^aiworks portal pair --portal (https:\/\/[\w.:-]+) --code ([A-Za-z0-9-]+)$/.exec(data.code.trim());
        const portal = pinned || data.portal.trim().replace(/\/$/, '');
        if (match && match[1] !== portal) { note.textContent = 'The address in the command does not match the portal.'; return; }
        const value = match ? match[2] : data.code.trim();
        code.value = '';
        request('pair', { portal, name: data.name.trim(), code: value });
      }, pinned ? hint(pinned) : field('Trusted Portal address', input('portal', 'https://portal.example.test', { type: 'url' })),
      field('2. Paste the one-time code or the copied command', code),
      field('3. Public farm name', input('name', 'Orchard', { maxlength: 80 })),
      hint('Pairing sends the code, farm name and public key. Choose projects after approval.')), pinned ? farms(pinned) : null),
      panel('Behind a router?', null, hint('Allow outbound HTTPS and secure WebSocket connections to the portal. Leave incoming ports closed.')));
      return;
    }
    const farm = link.farmId;
    const disconnect = el('details', {}, el('summary', {}, 'Disconnect this farm'),
      hint('This removes local permissions. Revoke this farm in Portal too. Paused work stays paused.'),
      button('Revoke local key', () => request('revoke', { farm })));
    const info = el('div', { class: 'portal-body' }, hint(link.portal), el('code', {}, 'Farm ID · ' + farm));
    if (link.keyCleanupPending) info.append(hint('Key removal failed. Restore the credential store and repeat the revocation.'));
    else if (!link.approved) {
      info.append(form('Approve and connect', () => request('approve', { portal: link.portal, farm }),
        el('label', { class: 'choice' }, el('input', { type: 'checkbox', required: true }),
          'I checked this portal and farm ID and approved the exact farm name in Farms.'),
        hint('Start the connector now and whenever this dashboard starts. No projects are shared yet.')));
    } else {
      const line = el('div', { class: 'portal-row' }, el('strong', { 'data-connection': '', role: 'status' }));
      const start = button('Connect automatically', () => request('start'), 'primary');
      start.dataset.reconnect = '';
      line.append(start);
      if (link.automatic) line.append(button('Stop and turn off autostart', () => request('stop')));
      info.append(line, hint('Outbound only · Closing the browser does not stop the dashboard service.'));
    }
    info.append(disconnect);
    const next = link.approved ? 'Manage the connection on this computer.' :
      'In Farms, choose Check connection and approve the name shown here. Then confirm below.';
    cards.append(panel(link.name, link.keyCleanupPending ? 'Disconnected' : next, info, farms(link.portal)));
    display(root, connection);
    if (!link.approved) return;
    const available = choices.filter(key => !link.projects.some(p => p.key === key));
    cards.append(panel('Share a project', link.projects.length || !available.length
      ? 'Only selected projects are sent. To change visibility, stop sharing and add the project again.'
      : 'No projects shared yet. Choose one below to see it in Farms. Only you can see it until you grant access in People.',
      available.length ? form('Share project', data => request('share', data),
        field('Local project', choice('project', [['', 'Choose a project'], ...available.map(key => [key, key])])),
        field('Public project name', input('name', 'Garden', { maxlength: 80 })),
        field('Visibility', choice('visibility', [['counters', 'Counts only'], ['titles', 'Steps, progress and error categories']])),
        hint('Steps use numbers and stage names. Source code, original titles, logs and paths stay here.'))
        : hint(choices.length ? 'All available projects are shared.' : 'Connect a project on this computer first.')));
    for (const p of link.projects) {
      const body = el('div', { class: 'portal-body' }, hint(p.key + ' · ' + (p.visibility === 'titles' ? 'Steps and progress' : 'Counts only')),
        hint('In Portal → People, choose View only or Manage. Commands also need permission here, even for you. Use the Person ID next to the name.'));
      for (const { person, kind } of p.permissions) {
        body.append(el('div', { class: 'portal-row' }, el('code', {}, person), labels[kind],
          button('Remove', () => request('disallow', { project: p.key, person, command: kind }))));
      }
      body.append(form('Allow command', data => request('allow', { ...data, project: p.key }),
        field('Person ID', input('person', 'Paste the ID from People', { maxlength: 36 })),
        field('Command', choice('command', Object.entries(labels).filter(([k]) => k !== 'retry' || p.visibility === 'titles')))));
      cards.append(panel(p.name, 'Shared project', body, button('Stop sharing', () => request('unshare', { project: p.key }))));
    }
  }
  void request('status');
}

function display(root, connection) {
  const line = root.querySelector('[data-connection]');
  if (!line) return;
  root.querySelector('[data-reconnect]').hidden = !['stopped', 'offline'].includes(connection.status);
  line.textContent = ({ address: 'The Portal address changed. Check the installation before reconnecting.', online: 'Connected', connecting: 'Connecting…', offline: 'Automatic connection off',
    stopped: 'Connection stopped. Check approval, the key and other sessions, then reconnect.',
    retrying: 'Connection lost · retry in ' + connection.seconds + 's' })[connection.status] || 'Status unavailable';
  line.className = connection.status === 'online' ? 'badge done' : 'subtext';
}
