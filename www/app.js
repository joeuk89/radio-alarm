// The web UI. It only draws screens and passes changes to the native "Alarm" plugin;
// scheduling, playback and the lock-screen alarm are all native Android code.

const $ = (id) => document.getElementById(id);

const timeFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
const secFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const dateFmt = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const dayFmt = new Intl.DateTimeFormat('en-GB', { weekday: 'short' });

const DAY_LETTERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const DAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DAY_FULL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const pad = (n) => String(n).padStart(2, '0');
const clone = (o) => JSON.parse(JSON.stringify(o));

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---- Talking to the native side -------------------------------------------------------------

const native = window.Capacitor && window.Capacitor.nativePromise ? window.Capacitor : null;

// Opened in an ordinary browser there is no native side; pretend, so the layout can be looked at.
const mock = {
  alarms: [
    { id: 1, hour: 7, minute: 0, enabled: true, days: [true, true, true, true, true, false, false], stationName: 'BBC Radio 4', stationUrl: 'radio4', stationHls: true, startVolume: 5, endVolume: 60, rampSeconds: 180, snoozeMinutes: 9, quick: false, quickMinutes: 25, triggerAt: 0, fired: false, skipDate: '', fallbackEnabled: false, fallbackAfterMinutes: 10, fallbackSound: 'chime', fallbackVolume: 70 },
  ],
  failureTone: 'chime',
  favourites: [
    { name: 'BBC Radio 4', url: 'radio4', hls: true, detail: 'United Kingdom · Talk, news' },
    { name: 'BBC World Service', url: 'ws', hls: true, detail: 'United Kingdom · News, talk' },
  ],
  nextTrigger: 0, snoozeUntil: 0, ringing: false,
  checks: { exactAlarms: true, notifications: true, fullScreen: true, battery: false },
  preview: { status: 'idle', url: '' },
};

function mockCall(method, o) {
  if (method === 'saveAlarm') {
    const a = clone(o.alarm);
    if (a.quick) { mock.quickTemplate = clone(a); delete mock.quickTemplate.id; }
    if (!a.id) { a.id = Math.max(0, ...mock.alarms.map((x) => x.id)) + 1; mock.alarms.push(a); }
    else mock.alarms = mock.alarms.map((x) => (x.id === a.id ? a : x));
  }
  if (method === 'setEnabled') mock.alarms.forEach((x) => { if (x.id === o.id) { x.enabled = o.enabled; x.skipDate = ''; } });
  if (method === 'skipNext') mock.alarms.forEach((x) => { if (x.id === o.id) x.skipDate = o.skip ? 'next' : ''; });
  if (method === 'setFailureTone') mock.failureTone = o.sound;
  if (method === 'deleteAlarm') mock.alarms = mock.alarms.filter((x) => x.id !== o.id);
  if (method === 'setFavourites') mock.favourites = clone(o.favourites);
  if (method === 'testAlarm') return { scheduled: true, at: Date.now() + o.seconds * 1000 };
  if (method === 'previewStart') mock.preview = { status: 'playing', url: o.url };
  if (method === 'previewStop') mock.preview = { status: 'idle', url: '' };
  if (method.startsWith('preview') && method !== 'previewAlarm') return mock.preview;
  // Work out roughly what the native side would: when each alarm next rings.
  const now = Date.now();
  const occurrences = (a) => {
    if (a.quick) return a.triggerAt > now ? [a.triggerAt] : [];
    const list = [];
    for (let i = 0; i < 15 && list.length < 2; i++) {
      const d = new Date(now); d.setDate(d.getDate() + i); d.setHours(a.hour, a.minute, 0, 0);
      const repeats = a.days.some(Boolean);
      if (d.getTime() > now && (!repeats || a.days[(d.getDay() + 6) % 7])) list.push(d.getTime());
    }
    return list;
  };
  mock.nextTrigger = 0;
  for (const a of mock.alarms) {
    const [first, second] = a.enabled ? occurrences(a) : [];
    a.skipped = a.skipDate && a.days.some(Boolean) ? first || 0 : 0;
    a.next = (a.skipped ? second : first) || 0;
    if (a.next && (!mock.nextTrigger || a.next < mock.nextTrigger)) mock.nextTrigger = a.next;
  }
  return clone(mock);
}

function call(method, options = {}) {
  if (native) return native.nativePromise('Alarm', method, options);
  return Promise.resolve(mockCall(method, options));
}

// ---- State ----------------------------------------------------------------------------------

let state = null;      // everything the native side knows
let draft = null;      // the alarm being edited
let draftOriginal = ''; // how it looked when the editor opened, to spot unsaved changes
let view = 'home';
let preview = { status: 'idle', url: '' };
let previewTimer = null;
let results = null;    // station search results, or null before any search
let searchSeq = 0;
let searchTimer = null;

let editInfo = { next: 0, skipped: 0, enabled: false }; // what the saved alarm is due to do
let quickTouched = false; // has the length of a quick alarm been changed in the editor?
let soundTarget = '';     // what the sound picker is choosing: 'fallback' or 'failure'
let tonePlaying = '';

function openEditor(alarm) {
  editInfo = { next: alarm.next || 0, skipped: alarm.skipped || 0, enabled: !!alarm.enabled };
  delete alarm.next;
  delete alarm.skipped;
  draft = alarm;
  draftOriginal = JSON.stringify(alarm);
  quickTouched = !alarm.id;
  go('edit');
}

function newAlarm() {
  const fav = (state && state.favourites && state.favourites[0]) || { name: 'BBC Radio 4', url: '', hls: true };
  return {
    id: 0, hour: 7, minute: 0, enabled: true,
    days: [true, true, true, true, true, false, false],
    stationName: fav.name, stationUrl: fav.url, stationHls: !!fav.hls,
    startVolume: 5, endVolume: 60, rampSeconds: 180, snoozeMinutes: 9,
    quick: false, quickMinutes: 25, triggerAt: 0, fired: false, skipDate: '',
    fallbackEnabled: false, fallbackAfterMinutes: 10,
    fallbackSound: (state && state.failureTone) || 'chime', fallbackVolume: 70,
  };
}

// A quick alarm starts from the settings of the last one, so a repeat nap is two taps.
function newQuickAlarm() {
  return Object.assign(newAlarm(), (state && state.quickTemplate) || {}, {
    id: 0, enabled: true, quick: true, triggerAt: 0, fired: false, skipDate: '',
    days: [false, false, false, false, false, false, false],
  });
}

const when = (ms) => `${dayFmt.format(new Date(ms))} ${timeFmt.format(new Date(ms))}`;

function duration(mins) {
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}

const TONES = [
  { key: 'chime', name: 'Rising chime', detail: 'Three soft notes upwards' },
  { key: 'falling', name: 'Falling chime', detail: 'The same three notes, downwards' },
  { key: 'two_bells', name: 'Two bells', detail: 'Two slow, ringing notes' },
  { key: 'pentatonic', name: 'Five-note rise', detail: 'A quicker run of five notes' },
  { key: 'swell', name: 'Soft swell', detail: 'Two chords that fade in' },
  { key: 'music_box', name: 'Music box', detail: 'A light, higher phrase' },
];
const toneName = (key) => (TONES.find((t) => t.key === key) || TONES[0]).name;

function daysSummary(days) {
  const on = days.map((d, i) => (d ? i : -1)).filter((i) => i >= 0);
  if (on.length === 0) return 'Once';
  if (on.length === 7) return 'Every day';
  const first = on[0];
  const last = on[on.length - 1];
  if (on.length >= 3 && last - first + 1 === on.length) return `${DAY_SHORT[first]}–${DAY_SHORT[last]}`;
  return on.map((i) => DAY_SHORT[i]).join(', ');
}

function rampSummary(a) {
  if (a.rampSeconds <= 0 || a.startVolume >= a.endVolume) return `${a.endVolume}%`;
  return `${a.startVolume}% → ${a.endVolume}% over ${Math.round(a.rampSeconds / 60)} min`;
}

// ---- Navigation -----------------------------------------------------------------------------
// Each screen is a history entry, so the phone's back gesture works.

const VIEWS = ['home', 'edit', 'stations', 'sounds', 'setup'];

function go(name) { location.hash = name; }
function back() { history.back(); }

function route() {
  let name = location.hash.replace('#', '') || 'home';
  if (!VIEWS.includes(name)) name = 'home';
  if ((name === 'edit' || name === 'stations') && !draft) {
    history.replaceState(null, '', location.pathname);
    name = 'home';
  }
  if (name === 'sounds' && (!soundTarget || (soundTarget === 'fallback' && !draft))) {
    history.replaceState(null, '', location.pathname);
    name = 'home';
  }
  if (view === 'stations' && name !== 'stations') stopPreview();
  if (view === 'sounds' && name !== 'sounds') stopTone();
  // Leaving the editor ends any alarm preview that is still playing.
  if (view === 'edit' && name === 'home') call('stopAlarmPreview');
  view = name;
  for (const v of VIEWS) $('view-' + v).hidden = v !== name;
  window.scrollTo(0, 0);
  render();
}

// ---- Home -----------------------------------------------------------------------------------

function tick() {
  const now = new Date();
  $('clock').textContent = timeFmt.format(now);
  $('date').textContent = dateFmt.format(now).replace(',', '');
  if (view === 'home' && state) renderHome(); else renderNext();
  if (view === 'edit') renderEdit();
  // Run again just after the next minute starts, so the clock never lags.
  setTimeout(tick, 60000 - (now.getSeconds() * 1000 + now.getMilliseconds()) + 50);
}

function renderNext() {
  const line = $('next');
  const action = $('nextAction');
  action.hidden = true;
  if (!state) return;
  const now = Date.now();

  if (scheduleFailed) {
    line.textContent = 'Could not set the alarm — open the reliability check';
  } else if (state.ringing) {
    line.textContent = 'Alarm ringing';
    action.textContent = 'Stop';
    action.onclick = () => call('stopRinging').then(() => setTimeout(refresh, 600));
    action.hidden = false;
  } else if (state.snoozeUntil > now) {
    line.textContent = 'Snoozed until ' + timeFmt.format(new Date(state.snoozeUntil));
    action.textContent = 'Cancel snooze';
    action.onclick = () => call('cancelSnooze').then(render);
    action.hidden = false;
  } else if (state.nextTrigger > now) {
    const mins = Math.max(1, Math.round((state.nextTrigger - now) / 60000));
    line.textContent = `Next alarm in ${duration(mins)} · ${when(state.nextTrigger)}`;
  } else {
    line.textContent = state.alarms.length ? 'No alarms on' : 'No alarms yet';
  }
}

function renderHome() {
  const box = $('alarms');
  box.replaceChildren();
  // Quick alarms first (soonest on top), then the rest by time of day.
  const order = (x) => (x.quick ? x.triggerAt - 1e15 : x.hour * 60 + x.minute);
  const alarms = state.alarms.slice().sort((x, y) => order(x) - order(y));
  const now = Date.now();

  if (!alarms.length) {
    box.appendChild(el('p', 'card empty muted', 'Add an alarm to wake up to the radio.'));
  }
  for (const a of alarms) {
    const card = el('div', 'card alarm-card' + (a.enabled ? '' : ' off'));
    const main = el('div', 'alarm-main');
    const open = el('button', 'alarm-open');

    if (a.quick) {
      const at = new Date(a.triggerAt);
      let status = `in ${duration(Math.max(1, Math.round((a.triggerAt - now) / 60000)))}`;
      if (a.fired) status = state.ringing ? 'ringing' : state.snoozeUntil > now ? 'snoozed' : 'finished';
      open.appendChild(el('span', 'tag', 'Quick alarm'));
      open.appendChild(el('div', 'alarm-time', timeFmt.format(at)));
      open.appendChild(el('div', 'alarm-station ellipsis', a.stationName));
      open.appendChild(el('div', 'muted small', `Rings ${status} · ${rampSummary(a)}`));
      main.appendChild(open);
      if (!a.fired) {
        open.addEventListener('click', () => { openEditor(clone(a)); });
        const cancel = el('button', 'dismiss');
        cancel.innerHTML = ICON_CROSS;
        cancel.setAttribute('aria-label', `Cancel the quick alarm at ${timeFmt.format(at)}`);
        cancel.addEventListener('click', () => call('deleteAlarm', { id: a.id }).then(render));
        main.appendChild(cancel);
      }
      card.appendChild(main);
      box.appendChild(card);
      continue;
    }

    open.appendChild(el('div', 'alarm-time', `${pad(a.hour)}:${pad(a.minute)}`));
    open.appendChild(el('div', 'alarm-station ellipsis', a.stationName));
    open.appendChild(el('div', 'muted small', `${daysSummary(a.days)} · ${a.enabled ? rampSummary(a) : 'off'}`));
    open.addEventListener('click', () => { openEditor(clone(a)); });

    const toggle = el('button', 'toggle');
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', String(a.enabled));
    toggle.setAttribute('aria-label', `Alarm at ${pad(a.hour)}:${pad(a.minute)}`);
    const track = el('span', 'track');
    track.appendChild(el('span', 'thumb'));
    toggle.appendChild(track);
    toggle.addEventListener('click', () => call('setEnabled', { id: a.id, enabled: !a.enabled }).then(afterSave));

    main.append(open, toggle);
    card.appendChild(main);

    // Skip once: leave out just the next occurrence of a repeating alarm.
    if (a.enabled && a.days.some(Boolean) && (a.skipped || a.next)) {
      const foot = el('div', 'alarm-foot');
      const link = el('button', 'link');
      if (a.skipped) {
        foot.appendChild(el('span', 'accent-text ellipsis',
          `Skipping ${when(a.skipped)}` + (a.next ? ` · next ${when(a.next)}` : '')));
        link.textContent = 'Undo';
      } else {
        link.textContent = `Skip ${when(a.next)}`;
      }
      link.addEventListener('click', () => call('skipNext', { id: a.id, skip: !a.skipped }).then(afterSave));
      foot.appendChild(link);
      card.appendChild(foot);
    }
    box.appendChild(card);
  }

  $('setupDot').hidden = Object.values(state.checks).every(Boolean);
  renderNext();
}

let scheduleFailed = false;

function afterSave(result) {
  if (result) scheduleFailed = result.scheduled === false;
  render(result);
}

// ---- Edit alarm -----------------------------------------------------------------------------

function renderEdit() {
  if (!draft) return;
  $('editTitle').textContent = draft.quick ? 'Quick alarm' : draft.id ? 'Edit alarm' : 'New alarm';
  $('editTimeWrap').hidden = draft.quick;
  $('editRepeat').hidden = draft.quick;
  $('editQuick').hidden = !draft.quick;
  if (draft.quick) {
    const input = $('editQuickMinutes');
    if (document.activeElement !== input) input.value = String(draft.quickMinutes);
    const chips = $('editQuickChips');
    chips.replaceChildren();
    for (const m of QUICK_PRESETS) {
      const chip = el('button', 'chip', String(m));
      chip.setAttribute('aria-pressed', String(m === draft.quickMinutes));
      chip.setAttribute('aria-label', `${m} minutes`);
      chip.addEventListener('click', () => { input.blur(); setQuickMinutes(m); });
      chips.appendChild(chip);
    }
    const at = quickTouched ? Date.now() + draft.quickMinutes * 60000 : draft.triggerAt;
    $('editQuickNote').textContent = `Rings at ${timeFmt.format(new Date(at))}, then deletes itself once stopped`;
  }
  const time = `${pad(draft.hour)}:${pad(draft.minute)}`;
  $('editTimeText').textContent = time;
  if ($('editTime').value !== time) $('editTime').value = time;

  const days = $('editDays');
  days.replaceChildren();
  draft.days.forEach((on, i) => {
    const b = el('button', 'day', DAY_LETTERS[i]);
    b.setAttribute('aria-pressed', String(on));
    b.setAttribute('aria-label', DAY_FULL[i]);
    b.addEventListener('click', () => { draft.days[i] = !draft.days[i]; renderEdit(); });
    days.appendChild(b);
  });
  $('editDaysNote').textContent = draft.days.some(Boolean)
    ? daysSummary(draft.days)
    : 'Rings once, then switches off';
  $('editAllDays').textContent = draft.days.every(Boolean) ? 'Clear days' : 'Every day';

  $('editStationName').textContent = draft.stationName;

  sliders.startVolume.set(draft.startVolume);
  sliders.endVolume.set(draft.endVolume);
  sliders.rampMinutes.set(Math.round(draft.rampSeconds / 60));
  sliders.snoozeMinutes.set(draft.snoozeMinutes);
  $('startVolumeValue').textContent = draft.startVolume + '%';
  $('endVolumeValue').textContent = draft.endVolume + '%';
  $('rampMinutesValue').textContent = draft.rampSeconds ? Math.round(draft.rampSeconds / 60) + ' min' : 'Off';
  $('snoozeMinutesValue').textContent = draft.snoozeMinutes + ' min';

  // Skip once is offered for a saved, repeating alarm whose time and days are not being changed.
  const skipRow = $('editSkip');
  const canSkip = !!draft.id && !draft.quick && editInfo.enabled && !scheduleChanged()
    && draft.days.some(Boolean) && !!(editInfo.skipped || editInfo.next);
  skipRow.hidden = !canSkip;
  if (canSkip) {
    $('editSkipText').textContent = editInfo.skipped
      ? `Skipping ${when(editInfo.skipped)}`
      : `Next: ${when(editInfo.next)}`;
    $('editSkipAction').textContent = editInfo.skipped ? 'Undo' : 'Skip';
  }

  $('fallbackEnabled').setAttribute('aria-checked', String(draft.fallbackEnabled));
  $('fallbackOptions').hidden = !draft.fallbackEnabled;
  sliders.fallbackAfter.set(draft.fallbackAfterMinutes);
  sliders.fallbackVolume.set(draft.fallbackVolume);
  $('fallbackAfterValue').textContent = draft.fallbackAfterMinutes + ' min';
  $('fallbackVolumeValue').textContent = draft.fallbackVolume + '%';
  $('fallbackSoundName').textContent = toneName(draft.fallbackSound);
  const rampMinutes = Math.round(draft.rampSeconds / 60);
  const early = draft.endVolume > draft.startVolume && draft.fallbackAfterMinutes * 60 < draft.rampSeconds;
  $('fallbackWarning').hidden = !early;
  $('fallbackWarning').textContent = `Starts before the radio reaches full volume (the ramp takes ${rampMinutes} min).`;

  $('editDelete').hidden = !draft.id;
}

const QUICK_PRESETS = [10, 20, 25, 30, 45, 60, 90];

function setQuickMinutes(minutes) {
  draft.quickMinutes = Math.max(1, Math.min(720, Math.round(minutes)));
  quickTouched = true;
  renderEdit();
}
$('editQuickMinutes').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  if (e.target.value !== '' && Number.isFinite(v) && v >= 1) setQuickMinutes(v);
});
$('editQuickMinutes').addEventListener('blur', renderEdit);
$('editQuickMinutes').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

function scheduleChanged() {
  const before = JSON.parse(draftOriginal);
  return before.hour !== draft.hour || before.minute !== draft.minute
    || JSON.stringify(before.days) !== JSON.stringify(draft.days);
}

// Skipping takes effect straight away; it is not one of the changes that Save or Cancel decide.
$('editSkip').addEventListener('click', () => {
  call('skipNext', { id: draft.id, skip: !editInfo.skipped }).then((result) => {
    state = result;
    scheduleFailed = result.scheduled === false;
    const saved = result.alarms.find((x) => x.id === draft.id);
    if (!saved || !draft) return;
    editInfo = { next: saved.next || 0, skipped: saved.skipped || 0, enabled: !!saved.enabled };
    const before = JSON.parse(draftOriginal);
    before.skipDate = saved.skipDate;
    draftOriginal = JSON.stringify(before);
    draft.skipDate = saved.skipDate;
    renderEdit();
  });
});

$('fallbackEnabled').addEventListener('click', () => {
  draft.fallbackEnabled = !draft.fallbackEnabled;
  // Default to starting a little after the radio has reached full volume.
  if (draft.fallbackEnabled && draft.fallbackAfterMinutes * 60 < draft.rampSeconds) {
    draft.fallbackAfterMinutes = Math.min(60, Math.round(draft.rampSeconds / 60) + 5);
  }
  renderEdit();
});
$('fallbackSound').addEventListener('click', () => { soundTarget = 'fallback'; go('sounds'); });
$('fallbackPreview').addEventListener('click', () => call('previewAlarm', { alarm: draft, fallbackNow: true }));

$('editTime').addEventListener('change', (e) => {
  const [h, m] = e.target.value.split(':').map(Number);
  if (Number.isFinite(h) && Number.isFinite(m)) { draft.hour = h; draft.minute = m; }
  renderEdit();
});

$('editAllDays').addEventListener('click', () => {
  const all = draft.days.every(Boolean);
  draft.days = draft.days.map(() => !all);
  renderEdit();
});

// Sliders respond only to a sideways drag (or a clean tap), never to a swipe that is scrolling
// the page, and a drag moves the value from where it was instead of jumping to the finger.
function makeSlider(id, onInput) {
  const node = $(id);
  const min = Number(node.dataset.min);
  const max = Number(node.dataset.max);
  const THUMB = 24;
  let value = min;
  let touch = null;

  const paint = () => {
    node.style.setProperty('--f', String((value - min) / (max - min)));
    node.setAttribute('aria-valuenow', String(value));
  };
  const fromUser = (v) => {
    v = Math.round(Math.max(min, Math.min(max, v)));
    if (v !== value) { value = v; paint(); onInput(v); }
  };
  node.setAttribute('aria-valuemin', String(min));
  node.setAttribute('aria-valuemax', String(max));

  node.addEventListener('pointerdown', (e) => {
    touch = { id: e.pointerId, x: e.clientX, y: e.clientY, value, dragging: false };
  });
  node.addEventListener('pointermove', (e) => {
    if (!touch || e.pointerId !== touch.id) return;
    const dx = e.clientX - touch.x;
    const dy = e.clientY - touch.y;
    if (!touch.dragging) {
      if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(dy)) return;
      touch.dragging = true;
      node.classList.add('active');
      try { node.setPointerCapture(e.pointerId); } catch (err) { /* not essential */ }
    }
    fromUser(touch.value + (dx / Math.max(1, node.clientWidth - THUMB)) * (max - min));
  });
  const end = (e) => {
    if (!touch) return;
    const still = Math.abs(e.clientX - touch.x) < 6 && Math.abs(e.clientY - touch.y) < 6;
    if (e.type === 'pointerup' && !touch.dragging && still) {
      const box = node.getBoundingClientRect();
      fromUser(min + ((e.clientX - box.left - THUMB / 2) / Math.max(1, box.width - THUMB)) * (max - min));
    }
    touch = null;
    node.classList.remove('active');
  };
  node.addEventListener('pointerup', end);
  node.addEventListener('pointercancel', end);
  node.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { fromUser(value - 1); e.preventDefault(); }
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { fromUser(value + 1); e.preventDefault(); }
  });

  paint();
  return { set(v) { value = v; paint(); } };
}

const sliders = {
  startVolume: makeSlider('startVolume', (v) => {
    draft.startVolume = v;
    if (draft.endVolume < v) draft.endVolume = v;
    renderEdit();
  }),
  endVolume: makeSlider('endVolume', (v) => {
    draft.endVolume = v;
    if (draft.startVolume > v) draft.startVolume = v;
    renderEdit();
  }),
  rampMinutes: makeSlider('rampMinutes', (v) => { draft.rampSeconds = v * 60; renderEdit(); }),
  snoozeMinutes: makeSlider('snoozeMinutes', (v) => { draft.snoozeMinutes = v; renderEdit(); }),
  fallbackAfter: makeSlider('fallbackAfter', (v) => { draft.fallbackAfterMinutes = v; renderEdit(); }),
  fallbackVolume: makeSlider('fallbackVolume', (v) => { draft.fallbackVolume = v; renderEdit(); }),
};

$('editStation').addEventListener('click', () => go('stations'));
$('editCancel').addEventListener('click', back);
$('editCancelBottom').addEventListener('click', back);

function saveDraft() {
  // Saving an alarm switches it on: that is nearly always what was meant.
  draft.enabled = true;
  if (draft.quick) {
    // Count from the moment of saving, unless an existing quick alarm's length was left alone.
    if (quickTouched || !draft.triggerAt) draft.triggerAt = Date.now() + draft.quickMinutes * 60000;
    const at = new Date(draft.triggerAt);
    draft.hour = at.getHours();
    draft.minute = at.getMinutes();
  } else if (scheduleChanged()) {
    // A skip belonged to the old time and days.
    draft.skipDate = '';
  }
  call('saveAlarm', { alarm: draft }).then((result) => {
    draft = null;
    state = result;
    back();
    afterSave(result);
  });
}
$('editSave').addEventListener('click', saveDraft);
$('editSaveBottom').addEventListener('click', saveDraft);

$('editDelete').addEventListener('click', () => {
  ask(draft.quick ? 'Delete this quick alarm?' : `Delete the ${pad(draft.hour)}:${pad(draft.minute)} alarm?`, [
    { label: 'Keep', value: false },
    { label: 'Delete', value: true, kind: 'destructive' },
  ]).then((yes) => {
    if (!yes || !draft) return;
    call('deleteAlarm', { id: draft.id }).then((result) => {
      draft = null;
      state = result;
      back();
    });
  });
});

// Rings straight away with these settings, on the real alarm screen.
$('editPreview').addEventListener('click', () => call('previewAlarm', { alarm: draft }));

// ---- Dialog ---------------------------------------------------------------------------------

let dialogResolve = null;

/** Shows a question with buttons; resolves to the chosen button's value, or null if dismissed. */
function ask(text, buttons) {
  closeDialog(null);
  $('confirmText').textContent = text;
  const box = $('confirmActions');
  box.replaceChildren();
  box.classList.toggle('stacked', buttons.length > 2);
  for (const b of buttons) {
    const button = el('button', 'button' + (b.kind ? ' ' + b.kind : ''), b.label);
    button.addEventListener('click', () => closeDialog(b.value));
    box.appendChild(button);
  }
  $('confirm').hidden = false;
  return new Promise((resolve) => { dialogResolve = resolve; });
}
function closeDialog(answer) {
  $('confirm').hidden = true;
  if (dialogResolve) dialogResolve(answer);
  dialogResolve = null;
}
$('confirm').addEventListener('click', (e) => { if (e.target === $('confirm')) closeDialog(null); });

// ---- Back gesture ---------------------------------------------------------------------------
// The native side calls this when the phone's back gesture or button is used. Returning false
// means "nothing to go back to here", and Android sends the app to the background.

const draftChanged = () => !!draft && JSON.stringify(draft) !== draftOriginal;

window.handleBack = () => {
  if (!$('confirm').hidden) { closeDialog(null); return true; }
  if (view === 'home') return false;
  if (view === 'edit' && draftChanged()) {
    ask('Save the changes to this alarm?', [
      { label: 'Save', value: 'save', kind: 'primary' },
      { label: 'Discard changes', value: 'discard', kind: 'destructive' },
      { label: 'Keep editing', value: null },
    ]).then((answer) => {
      if (answer === 'save') saveDraft();
      if (answer === 'discard') back();
    });
    return true;
  }
  back();
  return true;
};

// ---- Station picker -------------------------------------------------------------------------

const ICON_PLAY = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="7 4 20 12 7 20"></polygon></svg>';
const ICON_STOP = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"></rect></svg>';
const ICON_STAR_ON = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><polygon points="12 3 14.8 9 21.3 9.6 16.4 14 17.9 20.5 12 17.1 6.1 20.5 7.6 14 2.7 9.6 9.2 9"></polygon></svg>';
const ICON_STAR_OFF = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><polygon points="12 3 14.8 9 21.3 9.6 16.4 14 17.9 20.5 12 17.1 6.1 20.5 7.6 14 2.7 9.6 9.2 9"></polygon></svg>';
const ICON_CROSS = '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"></line><line x1="18" y1="6" x2="6" y2="18"></line></svg>';
const ICON_TICK = '<svg class="mark" viewBox="0 0 24 24" fill="none" stroke="#E8E4DC" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="Chosen"><polyline points="5 12 10 17 19 7"></polyline></svg>';
const ICON_WARN = '<svg class="mark" viewBox="0 0 24 24" fill="none" stroke="#E8A33D" stroke-width="2" stroke-linecap="round" role="img" aria-label="Needs fixing"><circle cx="12" cy="12" r="9"></circle><line x1="12" y1="7.5" x2="12" y2="13"></line><line x1="12" y1="16.5" x2="12" y2="16.6"></line></svg>';

const isFavourite = (url) => state.favourites.some((f) => f.url === url);

function stationRow(station) {
  const testing = preview.url === station.url && (preview.status === 'loading' || preview.status === 'playing');
  const failed = preview.url === station.url && preview.status === 'error';
  const row = el('div', 'row' + (testing ? ' testing' : '') + (failed ? ' failed' : ''));

  const play = el('button', 'round' + (testing ? ' on' : ''));
  play.innerHTML = testing ? ICON_STOP : ICON_PLAY;
  play.setAttribute('aria-label', (testing ? 'Stop test of ' : 'Test play ') + station.name);
  play.addEventListener('click', () => (testing ? stopPreview() : startPreview(station)));

  const pick = el('button', 'pick');
  const text = el('div', 'text');
  text.appendChild(el('span', 'title', station.name));
  let sub = station.detail || '';
  if (testing) sub = preview.status === 'playing' ? 'Playing test…' : 'Loading…';
  if (failed) sub = 'Could not play this station';
  text.appendChild(el('span', 'sub', sub));
  pick.appendChild(text);
  if (draft && draft.stationUrl === station.url) pick.insertAdjacentHTML('beforeend', ICON_TICK);
  pick.addEventListener('click', () => {
    draft.stationName = station.name;
    draft.stationUrl = station.url;
    draft.stationHls = !!station.hls;
    back();
  });

  const fav = isFavourite(station.url);
  const star = el('button', 'star' + (fav ? ' on' : ''));
  star.innerHTML = fav ? ICON_STAR_ON : ICON_STAR_OFF;
  star.setAttribute('aria-label', (fav ? 'Remove from favourites: ' : 'Add to favourites: ') + station.name);
  star.addEventListener('click', () => toggleFavourite(station));

  row.append(play, pick, star);
  return row;
}

function renderStations() {
  const favBox = $('favourites');
  favBox.replaceChildren();
  if (state.favourites.length) {
    state.favourites.forEach((s) => favBox.appendChild(stationRow(s)));
  } else {
    favBox.appendChild(el('p', 'empty muted', 'No favourites yet. Search below and tap a star.'));
  }

  const box = $('results');
  const has = Array.isArray(results) && results.length > 0;
  $('resultsTitle').hidden = !has;
  box.hidden = !has;
  box.replaceChildren();
  if (has) results.forEach((s) => box.appendChild(stationRow(s)));
}

function toggleFavourite(station) {
  const list = isFavourite(station.url)
    ? state.favourites.filter((f) => f.url !== station.url)
    : state.favourites.concat([{ name: station.name, url: station.url, hls: !!station.hls, detail: station.detail || '' }]);
  state.favourites = list;
  call('setFavourites', { favourites: list });
  renderStations();
}

// Test-play runs through the same native player the alarm uses, so "it played here" means
// "it will play as an alarm".
function startPreview(station) {
  preview = { status: 'loading', url: station.url };
  renderStations();
  call('previewStart', { url: station.url, hls: !!station.hls });
  clearInterval(previewTimer);
  previewTimer = setInterval(() => {
    call('previewState').then((p) => {
      if (p.url !== preview.url) return;
      if (p.status !== preview.status) { preview = p; renderStations(); }
      if (p.status === 'error' || p.status === 'idle') clearInterval(previewTimer);
    });
  }, 700);
}

function stopPreview() {
  clearInterval(previewTimer);
  if (preview.url) call('previewStop');
  preview = { status: 'idle', url: '' };
  if (view === 'stations') renderStations();
}

// Station search uses the community Radio Browser directory. It has several mirror servers;
// try them in turn and remember the one that answers.
let radioBrowserHosts = ['de2.api.radio-browser.info', 'de1.api.radio-browser.info', 'fi1.api.radio-browser.info', 'all.api.radio-browser.info'];

async function radioBrowser(path) {
  let lastError = new Error('No server answered');
  for (const host of radioBrowserHosts.slice()) {
    try {
      const response = await fetch(`https://${host}${path}`, { headers: { 'User-Agent': 'RadioAlarm/1.0' } });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      radioBrowserHosts = [host].concat(radioBrowserHosts.filter((h) => h !== host));
      return data;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

function toStation(s) {
  const url = (s.url_resolved || s.url || '').trim();
  const tags = (s.tags || '').split(',').map((t) => t.trim()).filter(Boolean).slice(0, 2).join(', ');
  const quality = [s.codec, s.bitrate ? s.bitrate + 'k' : ''].filter(Boolean).join(' ');
  return {
    name: (s.name || '').trim() || 'Unnamed station',
    url,
    hls: s.hls === 1 || /\.m3u8(\?|$)/i.test(url),
    detail: [s.country, tags, quality].filter(Boolean).join(' · '),
  };
}

function search(query) {
  const seq = ++searchSeq;
  const note = $('searchNote');
  if (query.length < 2) {
    results = null;
    note.hidden = true;
    renderStations();
    return;
  }
  note.textContent = 'Searching…';
  note.hidden = false;
  const path = `/json/stations/search?name=${encodeURIComponent(query)}&limit=40&hidebroken=true&order=clickcount&reverse=true`;
  radioBrowser(path).then((list) => {
    if (seq !== searchSeq) return;
    const seen = new Set();
    results = list.map(toStation).filter((s) => s.url && !seen.has(s.url) && seen.add(s.url));
    note.hidden = results.length > 0;
    note.textContent = 'No stations found.';
    renderStations();
  }).catch(() => {
    if (seq !== searchSeq) return;
    results = null;
    note.textContent = 'Search failed. Check the internet connection and try again.';
    note.hidden = false;
    renderStations();
  });
}

$('search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const query = e.target.value.trim();
  searchTimer = setTimeout(() => search(query), 450);
});
$('search').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

// ---- Sound picker ---------------------------------------------------------------------------

function renderSounds() {
  const failure = soundTarget === 'failure';
  const chosen = failure ? state.failureTone : draft.fallbackSound;
  $('soundsTitle').textContent = failure ? 'Failure tone' : 'Fallback sound';
  $('soundsIntro').textContent = failure
    ? 'Played by every alarm when its station fails or goes silent, until the station comes back.'
    : 'Played by this alarm if the radio alone has not got it stopped.';

  const box = $('sounds');
  box.replaceChildren();
  for (const t of TONES) {
    const playing = tonePlaying === t.key;
    const row = el('div', 'row' + (playing ? ' testing' : ''));

    const play = el('button', 'round' + (playing ? ' on' : ''));
    play.innerHTML = playing ? ICON_STOP : ICON_PLAY;
    play.setAttribute('aria-label', (playing ? 'Stop ' : 'Play ') + t.name);
    play.addEventListener('click', () => {
      if (playing) { stopTone(); return; }
      tonePlaying = t.key;
      call('tonePreviewStart', { sound: t.key });
      renderSounds();
    });

    const pick = el('button', 'pick');
    const text = el('div', 'text');
    text.appendChild(el('span', 'title', t.name));
    text.appendChild(el('span', 'sub', playing ? 'Playing…' : t.detail));
    pick.appendChild(text);
    if (chosen === t.key) pick.insertAdjacentHTML('beforeend', ICON_TICK);
    pick.addEventListener('click', () => {
      if (failure) {
        state.failureTone = t.key;
        call('setFailureTone', { sound: t.key });
      } else {
        draft.fallbackSound = t.key;
      }
      back();
    });

    row.append(play, pick);
    box.appendChild(row);
  }
}

function stopTone() {
  if (tonePlaying) call('tonePreviewStop');
  tonePlaying = '';
  if (view === 'sounds') renderSounds();
}

$('failureTone').addEventListener('click', () => { soundTarget = 'failure'; go('sounds'); });

// ---- Reliability check ----------------------------------------------------------------------

const CHECKS = [
  { key: 'exactAlarms', title: 'Exact alarms', ok: 'Fires on the minute, even when idle', bad: 'Not allowed — alarms cannot be set' },
  { key: 'notifications', title: 'Notifications', ok: 'Needed to keep the radio playing', bad: 'Off — the alarm screen cannot appear' },
  { key: 'fullScreen', title: 'Full-screen alarm', ok: 'Shows snooze and stop over the lock screen', bad: 'Off — no alarm screen when locked' },
  { key: 'battery', title: 'Battery: unrestricted', ok: 'Android will not stop the app overnight', bad: 'Currently optimised — may be stopped overnight' },
];

function renderSetup() {
  const box = $('checks');
  box.replaceChildren();
  let allOk = true;
  for (const c of CHECKS) {
    const ok = !!state.checks[c.key];
    allOk = allOk && ok;
    const row = el('div', 'row' + (ok ? '' : ' bad'));
    row.insertAdjacentHTML('beforeend', ok ? ICON_TICK.replace('Chosen', 'Done') : ICON_WARN);
    const text = el('div', 'text');
    text.appendChild(el('span', 'title', c.title));
    text.appendChild(el('span', 'sub', ok ? c.ok : c.bad));
    row.appendChild(text);
    if (!ok) {
      const fix = el('button', 'fix', 'Fix');
      fix.addEventListener('click', () => call('fix', { which: c.key }));
      row.appendChild(fix);
    }
    box.appendChild(row);
  }
  $('setupIntro').textContent = allOk
    ? 'Everything Android needs is switched on.'
    : 'Android needs these switched on so the alarm always goes off. Tap Fix on each one.';
  $('failureToneName').textContent = toneName(state.failureTone);
  $('build').textContent = 'Build ' + (window.BUILD || 'local');
}

function test(badStream) {
  const usual = state.alarms.find((a) => !a.quick);
  const alarm = (usual && clone(usual)) || newAlarm();
  call('testAlarm', { alarm, seconds: 10, badStream }).then((result) => {
    $('testNote').textContent = result.scheduled
      ? `${badStream ? 'Failure-tone test' : 'Test alarm'} set for ${secFmt.format(new Date(result.at))}. Lock the phone now.`
      : 'Could not set the test — fix the items above first.';
  });
}
$('testRadio').addEventListener('click', () => test(false));
$('testBackup').addEventListener('click', () => test(true));

// ---- Shared ---------------------------------------------------------------------------------

function render(newState) {
  if (newState && newState.alarms) state = newState;
  if (!state) return;
  if (view === 'home') renderHome();
  if (view === 'edit') renderEdit();
  if (view === 'stations') renderStations();
  if (view === 'sounds') renderSounds();
  if (view === 'setup') renderSetup();
}

const refresh = () => call('getState').then((s) => {
  // Don't let a background refresh undo a favourite that is still being saved.
  if (state && view === 'stations') s.favourites = state.favourites;
  if (state && view === 'sounds') s.failureTone = state.failureTone;
  render(s);
}).catch(() => {});

$('addAlarm').addEventListener('click', () => openEditor(newAlarm()));
$('addQuick').addEventListener('click', () => openEditor(newQuickAlarm()));
$('openSetup').addEventListener('click', () => go('setup'));
document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', back));

window.addEventListener('hashchange', () => { closeDialog(null); route(); });
// Coming back from a settings screen or the alarm screen: re-read everything.
document.addEventListener('visibilitychange', () => { if (!document.hidden) { refresh(); $('clock').textContent = timeFmt.format(new Date()); } });
window.addEventListener('focus', refresh);
setInterval(refresh, 15000);

call('getState').then((s) => {
  state = s;
  route();
  tick();
});
