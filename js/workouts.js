// Dziennik treningów: rozpoczęcie treningu z planu, wpisywanie serii z podglądem
// poprzedniego treningu, podsumowanie i historia.

import { api } from './data/index.js';
import { icons } from './icons.js';
import { normalize, resolveExercise } from './library.js';
import { exerciseThumb } from './media.js';
import { afterUseMessage, currentPass, loadPasses, notifyAfterUse } from './passes.js';
import { notify } from './push.js';
import {
  BLOCK_TYPES, blockParams, blockResultLabel, blockResultPlaceholder, blockTitle, defaultBlock, formatClock, formatPace,
  isRun, isTimeBased, letterFor, parseClock, planLabels, planTargets, targetText,
} from './plan-utils.js';
import { $, html, toast, todayIso, formatDate, formatNumber, toNumber } from './ui.js';

const MAX_SETS = 12;

// Liczba w polu formularza po polsku: 57.5 → „57,5”.
const inputNumber = (value) => String(value).replace('.', ',');

// 1 seria, 2 serie, 5 serii
function plural(n, one, few, many) {
  if (n === 1) return one;
  const last = n % 10;
  const lastTwo = n % 100;
  return last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14) ? few : many;
}

export function formatSet(set) {
  if (set.distance_m != null) {
    const km = `${formatNumber(Number(set.distance_m) / 1000, 2)} km`;
    if (set.duration_s == null) return km;
    const pace = formatPace(set.duration_s, Number(set.distance_m));
    return [km, formatClock(set.duration_s), pace && `${pace}/km`].filter(Boolean).join(' · ');
  }
  const weight = set.weight != null && Number(set.weight) > 0 ? `${formatNumber(set.weight, 2)} kg` : '';
  const amount = set.duration_s != null ? `${set.duration_s} s` : set.reps != null ? `${set.reps}` : '';
  if (weight && amount) return `${weight} × ${amount}`;
  return weight || (set.duration_s != null ? amount : amount ? `${amount} powt.` : '–');
}

function volumeOf(sets) {
  return sets.reduce((sum, s) => sum + (Number(s.weight) || 0) * (Number(s.reps) || 0), 0);
}

// Dla każdego ćwiczenia: serie z ostatniego treningu, w którym było robione.
// Najpierw szukamy w treningach z tego samego planu i dnia, potem w pozostałych.
export function previousByExercise(allSets, { planId, day, excludeId }) {
  const workouts = new Map();
  for (const set of allSets) {
    if (set.workout_id === excludeId) continue;
    if (!workouts.has(set.workout_id)) {
      workouts.set(set.workout_id, {
        date: set.performed_on,
        created: set.workout_created_at ?? '',
        same: Boolean(planId) && set.plan_id === planId && (set.day || '') === (day || ''),
        byName: new Map(),
      });
    }
    const byName = workouts.get(set.workout_id).byName;
    const key = normalize(set.exercise_name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(set);
  }
  const ordered = [...workouts.values()].sort((a, b) => Number(b.same) - Number(a.same)
    || b.date.localeCompare(a.date) || b.created.localeCompare(a.created));
  const result = new Map();
  for (const w of ordered) {
    for (const [key, sets] of w.byName) {
      if (!result.has(key)) result.set(key, { date: w.date, sets: [...sets].sort((a, b) => a.set_number - b.set_number) });
    }
  }
  return result;
}

// ============================================================
// Wersje robocze: rozpoczęty trening zostaje w telefonie, można wyjść i wrócić.
// ============================================================

const DRAFT_PREFIX = 'trener-draft-v1:';
const DRAFT_MAX_AGE = 3 * 24 * 3600 * 1000;

function readDrafts(userId) {
  const drafts = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key?.startsWith(`${DRAFT_PREFIX}${userId}:`)) continue;
      const draft = JSON.parse(localStorage.getItem(key));
      if (Date.now() - draft.savedAt > DRAFT_MAX_AGE) continue;
      drafts.push({ ...draft, key });
    }
  } catch {
    return [];
  }
  return drafts.sort((a, b) => b.savedAt - a.savedAt);
}

function writeDraft(key, draft) {
  try {
    if (draft) localStorage.setItem(key, JSON.stringify({ ...draft, savedAt: Date.now() }));
    else localStorage.removeItem(key);
  } catch {
    // Brak miejsca lub tryb prywatny – trening działa dalej, tylko bez wersji roboczej.
  }
}

// Pasek „Trening w toku” na pozostałych ekranach (pomijamy ekran tego treningu).
export function draftBanner(userId, currentHash) {
  const drafts = readDrafts(userId).filter((d) => `#${d.href}` !== currentHash);
  if (!drafts.length) return '';
  return html`<div class="draft-bar">${drafts.map((d) => html`
    <div class="draft-item">
      <span class="grow">${icons.play} <strong>Trening w toku</strong><br><span class="small">${d.label}</span></span>
      <a class="btn btn-small" href="#${d.href}">Wróć</a>
      <button type="button" class="icon-btn" data-discard-draft="${d.key}" aria-label="Odrzuć rozpoczęty trening">${icons.trash}</button>
    </div>`)}</div>`;
}

export function discardDraft(key) {
  writeDraft(key, null);
}

// ============================================================
// Podgląd ostatnich tygodni: co było robione (ćwiczenia, ciężary, powtórzenia)
// ============================================================

function isoDate(date) {
  const d = new Date(date);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}

// Poniedziałek poprzedniego tygodnia.
function previousWeekStart(today = new Date()) {
  const d = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7) - 7);
  return isoDate(d);
}

function hasResult(set) {
  return set.weight != null || set.reps != null || set.duration_s != null || set.distance_m != null || set.done;
}

// Serie ćwiczenia w jednej linijce; jednakowe serie zwijane: „3 × 60 kg × 8”.
function setsLine(sets) {
  const parts = [];
  for (const set of sets) {
    const text = formatSet(set);
    if (parts.at(-1)?.text === text) parts.at(-1).count += 1;
    else parts.push({ text, count: 1 });
  }
  return parts.map((p) => (p.count > 1 ? `${p.count} × ${p.text}` : p.text)).join(', ');
}

// Ostatnia niepusta notatka przy każdym ćwiczeniu (po nazwie), z datą treningu.
function lastNotes(allSets, excludeId) {
  const notes = new Map();
  const ordered = allSets.filter((x) => x.note?.trim() && x.workout_id !== excludeId)
    .sort((a, b) => b.performed_on.localeCompare(a.performed_on) || (b.workout_created_at ?? '').localeCompare(a.workout_created_at ?? ''));
  for (const set of ordered) {
    const key = normalize(set.exercise_name);
    if (!notes.has(key)) notes.set(key, { note: set.note.trim(), date: set.performed_on });
  }
  return notes;
}

// Treningi od poniedziałku poprzedniego tygodnia, najnowsze na górze.
export function recentWorkouts(allSets, { excludeId } = {}) {
  const from = previousWeekStart();
  const byWorkout = new Map();
  for (const set of allSets) {
    if (set.workout_id === excludeId || set.performed_on < from) continue;
    if (!byWorkout.has(set.workout_id)) {
      byWorkout.set(set.workout_id, {
        id: set.workout_id, date: set.performed_on, created: set.workout_created_at ?? '', title: set.day || 'Trening', exercises: new Map(),
      });
    }
    const exercises = byWorkout.get(set.workout_id).exercises;
    if (!exercises.has(set.position)) exercises.set(set.position, { name: set.exercise_name, label: set.label, sets: [], result: '', note: '' });
    const ex = exercises.get(set.position);
    if (set.note) ex.note = set.note;
    if (set.block_result) ex.result = set.block_result;
    if (hasResult(set)) ex.sets.push(set);
  }
  return [...byWorkout.values()]
    .sort((a, b) => b.date.localeCompare(a.date) || b.created.localeCompare(a.created))
    .map((w) => ({
      ...w,
      exercises: [...w.exercises.entries()].sort(([a], [b]) => a - b)
        .map(([, ex]) => ({ ...ex, sets: ex.sets.sort((a, b) => a.set_number - b.set_number) })),
    }));
}

// addable: przy każdym ćwiczeniu przycisk „+”, który dodaje je do bieżącego treningu.
export function recentWorkoutsHtml(workouts, { addable = false } = {}) {
  if (!workouts.length) return html`<p class="muted small">Brak treningów w tym i poprzednim tygodniu.</p>`;
  return html`${workouts.map((w) => html`
    <div class="recent-wk">
      <p class="recent-head row gap"><span class="grow"><strong>${formatDate(w.date)}</strong> · ${w.title}</span>
        ${addable ? html`<button type="button" class="btn btn-small btn-outline" data-repeat-workout="${w.id}">${icons.copy} Powtórz cały</button>` : ''}</p>
      <ul class="recent-list">${w.exercises.map((ex) => html`<li>
        <span class="grow">${ex.label ? html`<span class="muted">${ex.label}</span> ` : ''}<strong>${ex.name}</strong>
          ${ex.sets.length ? html`<br><span class="small">${setsLine(ex.sets)}</span>` : ''}
          ${ex.result ? html`<br><span class="small">Wynik: ${ex.result}</span>` : ''}
          ${ex.note ? html`<br><span class="small muted">${icons.edit} ${ex.note}</span>` : ''}</span>
        ${addable ? html`<button type="button" class="icon-btn" data-copy-exercise="${ex.name}" aria-label="Dodaj ${ex.name} do treningu">${icons.plus}</button>` : ''}
      </li>`)}</ul>
    </div>`)}`;
}

// ============================================================
// Rozpoczęcie / edycja treningu
// ============================================================

export const FREE_WORKOUT = 'Trening dowolny';

export async function viewWorkoutEditor(ctx, { workoutId, planId, day, clientId, repeatId }) {
  const { me } = ctx;
  const existing = workoutId ? await api.getWorkout(workoutId) : null;
  if (workoutId && !existing) return ctx.viewNotFound();

  const planRef = existing ? existing.workout.plan_id : planId;
  const planData = planRef ? await api.getPlan(planRef).catch(() => null) : null;
  if (!existing && planId && !planData) return ctx.viewNotFound();

  // Trening dowolny: bez planu, ćwiczenia dodaje się w trakcie.
  const free = !planRef && !(existing?.workout.plan_name);
  const workout = existing?.workout ?? (planData ? {
    client_id: planData.plan.client_id,
    plan_id: planData.plan.id,
    plan_name: planData.plan.name,
    day: day ?? '',
    performed_on: todayIso(),
    notes: '',
  } : {
    client_id: clientId ?? me.id,
    plan_id: null,
    plan_name: '',
    day: FREE_WORKOUT,
    performed_on: todayIso(),
    notes: '',
  });
  const coachForClient = me.role === 'coach' && workout.client_id !== me.id;
  const [library, allSets, client, passes] = await Promise.all([
    api.listExercises(), api.listWorkoutSets(workout.client_id),
    workout.client_id !== me.id ? api.getProfile(workout.client_id).catch(() => null) : null,
    coachForClient && !existing ? loadPasses(workout.client_id) : null,
  ]);
  // Nowy trening podopiecznego zapisany przez trenera można od razu odbić z karnetu.
  const pass = passes ? currentPass(passes) : null;
  const passOption = pass;
  const recent = recentWorkouts(allSets, { excludeId: existing?.workout.id });

  // Wersja robocza tego treningu (zapisywana w telefonie przy każdej zmianie).
  const draftKey = `${DRAFT_PREFIX}${me.id}:${existing ? `edit:${existing.workout.id}`
    : planData ? `plan:${planData.plan.id}:${workout.day}` : `free:${workout.client_id}`}`;
  const draft = readDrafts(me.id).find((d) => d.key === draftKey) ?? null;
  if (draft) Object.assign(workout, { performed_on: draft.performedOn, notes: draft.notes, day: draft.title ?? workout.day });
  // „Poprzednio”: najpierw ten sam plan i dzień, a jeśli tam ćwiczenia nie było – ostatni dowolny trening z nim.
  const previous = previousByExercise(allSets, { planId: workout.plan_id, day: workout.day, excludeId: existing?.workout.id });
  // Notatka „przyklejona” do ćwiczenia tej osoby: ostatnia wpisana, dopóki nie zostanie nadpisana nową.
  const stickyNotes = lastNotes(allSets, existing?.workout.id);
  const stickyNote = (name) => stickyNotes.get(normalize(name)) ?? null;

  // Ćwiczenia z planu (dla danego dnia) – do celów i do nowego treningu.
  const planExercises = planData?.exercises ?? [];
  const planLabelsAll = planLabels(planExercises);
  const dayExercises = planExercises
    .map((ex, i) => ({ ex, label: planLabelsAll[i] }))
    .filter(({ ex }) => (ex.day || '') === (workout.day || ''));
  const planByName = new Map(dayExercises.map(({ ex }) => [normalize(ex.name), ex]));

  const blankSet = () => ({ weight: '', reps: '', time: '', distance: '', done: false });
  // Ćwiczenia z zapisanego treningu (do „Powtórz”): ta sama kolejność, superserie i bloki, ta sama liczba serii,
  // pola puste – na szaro podpowiedzi z tamtego treningu.
  const itemsFromWorkout = (workoutId) => {
    const byPosition = new Map();
    for (const set of allSets.filter((x) => x.workout_id === workoutId).sort((a, b) => a.position - b.position || a.set_number - b.set_number)) {
      if (!byPosition.has(set.position)) {
        const sticky = stickyNote(set.exercise_name)?.note ?? '';
        byPosition.set(set.position, {
          name: set.exercise_name, exercise_id: set.exercise_id, label: set.label, joined: false, note: sticky, carriedNote: sticky,
          sets: [], block: null, blockResult: '',
        });
      }
      const item = byPosition.get(set.position);
      if (set.block?.type) item.block = set.block;
      if (set.weight != null || set.reps != null || set.duration_s != null || set.distance_m != null || set.done) item.sets.push(blankSet());
    }
    const list = [...byPosition.values()];
    list.forEach((item, i) => {
      if (!item.sets.length) item.sets.push(blankSet());
      item.joined = i > 0 && /\d$/.test(item.label) && !item.label.endsWith('1') && item.label[0] === list[i - 1].label[0];
      if (item.joined) item.block = null;
    });
    return list;
  };
  const repeatTitle = repeatId ? allSets.find((x) => x.workout_id === repeatId)?.day ?? '' : '';

  let items;
  const draftModes = draft?.items.map((item) => ({ timeMode: item.timeMode, runMode: item.runMode }));
  if (draft) {
    items = draft.items;
    if (repeatId) toast('Masz rozpoczęty trening – dokończ go albo odrzuć, zanim powtórzysz inny', 'error');
  } else if (repeatId && free) {
    items = itemsFromWorkout(repeatId);
    if (repeatTitle) workout.day = repeatTitle;
  } else if (existing) {
    const byPosition = new Map();
    for (const set of existing.sets) {
      if (!byPosition.has(set.position)) {
        byPosition.set(set.position, {
          name: set.exercise_name, exercise_id: set.exercise_id, label: set.label, joined: false, note: '', sets: [],
          block: null, blockResult: '',
        });
      }
      const item = byPosition.get(set.position);
      if (set.note) item.note = set.note;
      if (set.block?.type) item.block = set.block;
      if (set.block_result) item.blockResult = set.block_result;
      if (set.weight != null || set.reps != null || set.duration_s != null || set.distance_m != null || set.done) {
        const run = set.distance_m != null;
        item.sets.push({
          weight: set.weight != null ? inputNumber(set.weight) : '',
          reps: set.reps != null ? String(set.reps) : '',
          // Bieg: czas jako „mm:ss”, dystans w km.
          time: set.duration_s != null ? (run ? formatClock(set.duration_s) : String(set.duration_s)) : '',
          distance: run ? inputNumber(Number(set.distance_m) / 1000) : '',
          done: set.done,
        });
      }
    }
    items = [...byPosition.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
    items.forEach((item, i) => {
      if (!item.sets.length) item.sets.push(blankSet());
      item.joined = i > 0 && /\d$/.test(item.label) && !item.label.endsWith('1') && item.label[0] === items[i - 1].label[0];
    });
  } else {
    items = dayExercises.map(({ ex, label }) => {
      const prev = previous.get(normalize(ex.name));
      const count = planTargets(ex).length || prev?.sets.length || 1;
      return {
        name: ex.name, exercise_id: ex.exercise_id ?? null, label: label.label, joined: label.joined,
        note: stickyNote(ex.name)?.note ?? '', carriedNote: stickyNote(ex.name)?.note ?? '',
        sets: Array.from({ length: count }, blankSet), block: ex.block?.type ? ex.block : null, blockResult: '',
      };
    });
  }

  // Ustawienia zależne od planu i historii; wywoływane też dla ćwiczeń dodanych w trakcie.
  const prepare = (item) => {
    item.showNote = Boolean(item.note);
    const plan = planByName.get(normalize(item.name));
    item.targets = plan ? planTargets(plan) : [];
    const prev = previous.get(normalize(item.name));
    // Bieg: dystans i czas zamiast kg i powtórzeń.
    item.runMode = item.targets.length
      ? isRun(item.targets)
      : Boolean(prev?.sets.some((x) => x.distance_m != null)) || item.sets.some((x) => x.distance !== '');
    // Ćwiczenie na czas (np. plank): zamiast powtórzeń wpisujemy sekundy.
    item.timeMode = !item.runMode && item.targets.length
      ? isTimeBased(item.targets)
      : Boolean(prev?.sets.some((x) => x.duration_s != null) && !prev.sets.some((x) => x.reps != null))
        || item.sets.some((x) => x.time !== '' && x.reps === '');
  };
  items.forEach(prepare);
  // Tryby przełączone ręcznie (na czas / bieg) wracają z wersji roboczej.
  draftModes?.forEach((modes, i) => Object.assign(items[i], modes));
  // Blok (EMOM/AMRAP/…) obejmuje pierwsze ćwiczenie grupy i dołączone do niego; w bloku jedno zadanie na rundę.
  const assignBlocks = () => {
    // Oznaczenia A, B1, B2… liczone na nowo (po dodaniu, usunięciu lub połączeniu ćwiczeń).
    const labels = planLabels(items.map((item) => ({ day: '', superset: item.joined })));
    items.forEach((item, i) => {
      item.label = labels[i].label;
    });
    let current = null;
    items.forEach((item) => {
      if (!item.joined) current = item.block ?? null;
      item.groupBlock = current;
      if (current && item.sets.length > 1) item.sets = item.sets.slice(0, 1);
    });
  };
  assignBlocks();

  // Szare podpowiedzi w polach: wyłącznie wynik z poprzedniego treningu (przy pierwszym treningu – puste).
  const ghostOf = (item, n) => {
    const prev = previous.get(normalize(item.name));
    const before = prev?.sets[n] ?? prev?.sets.at(-1);
    return {
      weight: before && Number(before.weight) > 0 ? Number(before.weight) : null,
      reps: before?.reps ?? null,
      time: before?.duration_s ?? null,
      distance: before?.distance_m != null ? Number(before.distance_m) / 1000 : null,
      clock: before?.duration_s != null ? formatClock(before.duration_s) : null,
    };
  };
  const previousBlockResult = (item) => previous.get(normalize(item.name))?.sets.find((x) => x.block_result)?.block_result ?? '';

  const backTo = existing ? `/workout/${existing.workout.id}`
    : planData ? `/plan/${workout.plan_id}`
      : me.role === 'coach' ? `/client/${workout.client_id}?tab=workouts` : '/';
  ctx.renderShell({
    title: existing ? 'Edytuj trening' : free ? FREE_WORKOUT : 'Trening',
    back: backTo,
    nav: me.role === 'coach' ? 'clients' : 'plans',
    body: html`
      <section class="card wk-top">
        <div class="grow">
          ${free
            ? html`<label>Nazwa treningu<input id="wk-title" value="${workout.day}" autocomplete="off" placeholder="np. Funkcjonalny – obwód"></label>`
            : html`<strong>${workout.plan_name}</strong>${workout.day ? html` · ${workout.day}` : ''}`}
          <p class="muted small"><span class="ghost-sample">Szare liczby</span> to ostatni wynik w danym ćwiczeniu (przy pierwszym razie pola są puste).
            Bez zmian? Stuknij numer serii, żeby ją odhaczyć. Progres? Najpierw wpisz nowy wynik.</p>
          <p class="muted small">Możesz spokojnie wyjść z tego ekranu – wpisane serie poczekają, a na górze aplikacji pojawi się „Trening w toku”.</p>
        </div>
        <label class="wk-date">Data<input type="date" id="wk-date" value="${workout.performed_on}" required></label>
      </section>
      <details class="card recent" id="wk-recent" ${free && !items.length ? 'open' : ''}>
        <summary><strong>Ostatnie treningi</strong> <span class="muted small">– ten i poprzedni tydzień (${recent.length})</span></summary>
        ${recentWorkoutsHtml(recent, { addable: true })}
      </details>
      <div id="wk-items" class="stack"></div>
      <section class="card wk-add">
        <label>Dodaj ćwiczenie
          <input id="wk-add-name" list="wk-add-list" autocomplete="off" placeholder="Zacznij pisać, np. Przysiad…">
        </label>
        <datalist id="wk-add-list">${library.map((e) => html`<option value="${e.name}">`)}</datalist>
        <button type="button" class="btn btn-outline" id="wk-add">${icons.plus} Dodaj</button>
      </section>
      <section class="card">
        <label>Notatka do treningu<textarea id="wk-notes" rows="2" placeholder="Samopoczucie, uwagi…">${workout.notes}</textarea></label>
      </section>
      ${passOption ? html`<label class="card pass-option">
        <input type="checkbox" id="wk-use-pass" ${passOption.status.state === 'active' ? 'checked' : ''}>
        <span class="grow"><strong>Odbij z karnetu</strong><br>
          <span class="muted small">Zostało ${passOption.status.left} z ${passOption.pass.sessions}${passOption.status.state === 'used' ? ' – karnet wykorzystany' : ''}</span></span>
      </label>` : ''}
      ${!existing ? html`<button type="button" class="btn btn-outline danger btn-block" id="wk-discard">${icons.trash} Odrzuć ten trening</button>` : ''}
      <div class="sticky-actions"><button class="btn btn-block" id="wk-save">${icons.check} Zapisz trening</button></div>`,
  });

  const container = $('#wk-items');
  // Ćwiczenia spoza planu (trening dowolny lub dodane w trakcie): łączenie w superserię i formaty bloków.
  const structureControls = (item, i, plan) => {
    if (plan) return '';
    const prevBlock = i > 0 ? items[i - 1].groupBlock : null;
    return html`
      ${i > 0 ? html`<label class="superset-toggle">
        <input type="checkbox" data-join ${item.joined ? 'checked' : ''}>
        <span>${prevBlock ? `W bloku ${BLOCK_TYPES[prevBlock.type]} z poprzednim ćwiczeniem` : 'Superseria z poprzednim ćwiczeniem'}</span>
      </label>` : ''}
      ${!item.joined ? html`<div class="block-edit">
        <label>Format
          <select data-wk-block-type>
            <option value="">Serie (standard)</option>
            ${Object.entries(BLOCK_TYPES).map(([key, label]) => html`<option value="${key}" ${item.block?.type === key ? 'selected' : ''}>${label}</option>`)}
          </select>
        </label>
        ${blockParams(item.block)}
      </div>` : ''}`;
  };
  const exerciseHead = (item, i, plan, prev, info) => html`
    ${structureControls(item, i, plan)}
    <div class="wk-head">
      <span class="ex-label">${item.label || i + 1}</span>
      <div class="grow">
        <strong>${item.name}</strong>
        ${!info && me.role === 'coach' ? html`<br><button type="button" class="chip chip-small" data-to-library>${icons.plus} Dodaj do bazy ćwiczeń</button>` : ''}
        ${plan?.rest && !item.groupBlock ? html`<br><span class="muted small">Przerwa: ${plan.rest}</span>` : ''}
        ${plan?.notes ? html`<br><span class="muted small">${plan.notes}</span>` : ''}
        ${prev ? html`<br><span class="muted small">Poprzednio: ${formatDate(prev.date)}</span>` : ''}
      </div>
      ${info ? html`<a href="#/exercise/${info.id}" target="_blank" class="wk-thumb" aria-label="Jak wykonać">${exerciseThumb(info, { animate: true })}</a>` : ''}
      ${!plan ? html`<button type="button" class="icon-btn danger" data-remove-item aria-label="Usuń ćwiczenie z treningu">${icons.trash}</button>` : ''}
    </div>`;

  // Notatka do ćwiczenia; przeniesiona z wcześniejszego treningu ma dopisek, skąd pochodzi.
  const noteField = (item, placeholder) => {
    const sticky = stickyNote(item.name);
    const carried = !existing && sticky && item.note.trim() === sticky.note.trim();
    return html`<label class="wk-note">Notatka do ćwiczenia
      <textarea data-note rows="2" placeholder="${placeholder}">${item.note}</textarea></label>
      ${carried ? html`<p class="muted small note-origin">Z treningu ${formatDate(sticky.date)} – zostaje przy tym ćwiczeniu, dopóki jej nie zmienisz.</p>` : ''}`;
  };

  // Tempo odcinka (min/km) z wpisanych wartości; puste, gdy brakuje dystansu albo czasu.
  const paceOf = (set) => {
    const km = toNumber(set.distance);
    const seconds = parseClock(set.time);
    const pace = km > 0 && seconds > 0 ? formatPace(seconds, km * 1000) : '';
    return pace ? `${pace}/km` : '';
  };

  const draw = () => {
    container.innerHTML = items.length ? html`${items.map((item, i) => {
      const info = resolveExercise(library, { id: item.exercise_id, name: item.name });
      const plan = planByName.get(normalize(item.name));
      const prev = previous.get(normalize(item.name));
      const next = items[i + 1];
      const inSuperset = item.joined || next?.joined;
      const amountKey = item.timeMode ? 'time' : 'reps';

      // Ćwiczenie w bloku: jedno zadanie na rundę, wynik całego bloku przy pierwszym ćwiczeniu.
      if (item.groupBlock) {
        const set = item.sets[0];
        const ghost = ghostOf(item, 0);
        const lastResult = !item.joined ? previousBlockResult(item) : '';
        return html`
          <section class="card wk-ex in-superset ${item.joined ? 'joined' : ''} ${set.done ? 'block-done' : ''}" data-item="${i}">
            ${!item.joined ? html`<p class="superset-head">${icons.link} ${blockTitle(item.groupBlock)}</p>` : ''}
            ${exerciseHead(item, i, plan, prev, info)}
            <table class="sets block-sets" data-set="0">
              <thead><tr><th>Zadanie</th><th>kg</th><th>${item.timeMode ? 'Czas (s)' : 'Powt.'}</th></tr></thead>
              <tbody><tr class="${set.done ? 'done' : ''}" data-set="0">
                <td class="set-target">${item.targets[0] ? targetText(item.targets[0]) || '–' : '–'}</td>
                <td><input data-k="weight" value="${set.weight}" inputmode="decimal" autocomplete="off" aria-label="Ciężar"
                  placeholder="${ghost.weight != null ? formatNumber(ghost.weight, 2) : ''}"></td>
                <td><input data-k="${amountKey}" value="${set[amountKey]}" inputmode="numeric" autocomplete="off" aria-label="${item.timeMode ? 'Czas' : 'Powtórzenia'}"
                  placeholder="${ghost[amountKey] ?? ''}"></td>
              </tr></tbody>
            </table>
            ${!item.joined ? html`<div class="block-result">
              <label>${blockResultLabel(item.groupBlock)}
                <input data-block-result value="${item.blockResult}" autocomplete="off"
                  placeholder="${lastResult ? `ostatnio: ${lastResult}` : blockResultPlaceholder(item.groupBlock)}"></label>
              <button type="button" class="btn ${set.done ? '' : 'btn-outline'}" data-block-done aria-pressed="${set.done}">
                ${icons.check} ${set.done ? 'Blok zrobiony' : 'Zrobione'}</button>
            </div>` : ''}
            <div class="wk-actions">
              <button type="button" class="chip ${item.showNote ? 'active' : ''}" data-toggle-note>${icons.edit} Notatka</button>
            </div>
            ${item.showNote ? noteField(item, 'Uwagi do ćwiczenia (technika, odczucia)…') : ''}
          </section>`;
      }

      const modeChips = plan ? '' : html`
        <label class="chip chip-check ${item.timeMode ? 'active' : ''}"><input type="checkbox" data-time-mode ${item.timeMode ? 'checked' : ''}> Na czas (s)</label>
        <label class="chip chip-check ${item.runMode ? 'active' : ''}"><input type="checkbox" data-run-mode ${item.runMode ? 'checked' : ''}> Bieg</label>`;

      // Bieg: odcinki z dystansem (km) i czasem (mm:ss), tempo liczone na bieżąco.
      if (item.runMode) {
        return html`
          <section class="card wk-ex ${inSuperset ? 'in-superset' : ''} ${item.joined ? 'joined' : ''}" data-item="${i}">
            ${inSuperset && !item.joined ? html`<p class="superset-head">${icons.link} Superseria – jedno po drugim</p>` : ''}
            ${exerciseHead(item, i, plan, prev, info)}
            <table class="sets run-log">
              <thead><tr><th>Odc.</th><th>Plan</th><th>km</th><th>Czas</th><th>Tempo</th></tr></thead>
              <tbody>${item.sets.map((set, n) => {
                const target = item.targets[n];
                const ghost = ghostOf(item, n);
                return html`<tr class="${set.done ? 'done' : ''}" data-set="${n}">
                  <td><button type="button" class="set-no set-toggle" data-done aria-pressed="${set.done}"
                    aria-label="Odcinek ${n + 1} – ${set.done ? 'zrobiony, stuknij aby cofnąć' : 'stuknij aby odhaczyć'}">${n + 1}</button></td>
                  <td class="set-target">${target ? targetText(target) || '–' : '–'}</td>
                  <td><input data-k="distance" value="${set.distance}" inputmode="decimal" autocomplete="off" aria-label="Dystans w km, odcinek ${n + 1}"
                    placeholder="${ghost.distance != null ? formatNumber(ghost.distance, 2) : ''}"></td>
                  <td><input data-k="time" value="${set.time}" inputmode="text" autocomplete="off" aria-label="Czas mm:ss, odcinek ${n + 1}"
                    placeholder="${ghost.clock ?? 'mm:ss'}"></td>
                  <td class="run-pace" data-pace>${paceOf(set)}</td>
                </tr>`;
              })}</tbody>
            </table>
            <div class="wk-actions">
              <button type="button" class="chip" data-add-set ${item.sets.length >= MAX_SETS ? 'disabled' : ''}>${icons.plus} Odcinek</button>
              <button type="button" class="chip" data-remove-set ${item.sets.length <= 1 ? 'disabled' : ''}>− Odcinek</button>
              <button type="button" class="chip ${item.showNote ? 'active' : ''}" data-toggle-note>${icons.edit} Notatka</button>
              ${modeChips}
            </div>
            ${item.showNote ? noteField(item, 'Uwagi do biegu (samopoczucie, tętno, trasa)…') : ''}
          </section>`;
      }

      return html`
        <section class="card wk-ex ${inSuperset ? 'in-superset' : ''} ${item.joined ? 'joined' : ''}" data-item="${i}">
          ${inSuperset && !item.joined ? html`<p class="superset-head">${icons.link} Superseria – jedno po drugim</p>` : ''}
          ${exerciseHead(item, i, plan, prev, info)}
          <table class="sets">
            <thead><tr><th>Seria</th><th>Plan</th><th>kg</th><th>${item.timeMode ? 'Czas (s)' : 'Powt.'}</th></tr></thead>
            <tbody>${item.sets.map((set, n) => {
              const target = item.targets[n];
              const ghost = ghostOf(item, n);
              return html`<tr class="${set.done ? 'done' : ''}" data-set="${n}">
                <td><button type="button" class="set-no set-toggle" data-done aria-pressed="${set.done}"
                  aria-label="Seria ${n + 1} – ${set.done ? 'zrobiona, stuknij aby cofnąć' : 'stuknij aby odhaczyć'}">${n + 1}</button></td>
                <td class="set-target">${target ? targetText(target) || '–' : '–'}</td>
                <td><input data-k="weight" value="${set.weight}" inputmode="decimal" autocomplete="off" aria-label="Ciężar seria ${n + 1}"
                  placeholder="${ghost.weight != null ? formatNumber(ghost.weight, 2) : ''}"></td>
                <td><input data-k="${amountKey}" value="${set[amountKey]}" inputmode="numeric" autocomplete="off"
                  aria-label="${item.timeMode ? 'Czas' : 'Powtórzenia'} seria ${n + 1}"
                  placeholder="${ghost[amountKey] ?? ''}"></td>
              </tr>`;
            })}</tbody>
          </table>
          <div class="wk-actions">
            <button type="button" class="chip" data-add-set ${item.sets.length >= MAX_SETS ? 'disabled' : ''}>${icons.plus} Seria</button>
            <button type="button" class="chip" data-remove-set ${item.sets.length <= 1 ? 'disabled' : ''}>− Seria</button>
            <button type="button" class="chip ${item.showNote ? 'active' : ''}" data-toggle-note>${icons.edit} Notatka</button>
            ${modeChips}
          </div>
          ${item.showNote ? noteField(item, 'Uwagi do ćwiczenia (technika, odczucia)…') : ''}
        </section>`;
    })}` : ctx.emptyState(free ? 'Dodaj pierwsze ćwiczenie poniżej.' : 'Ten dzień planu nie ma ćwiczeń.');
  };
  // Zapis wersji roboczej – tylko gdy coś już wpisano (samo otwarcie treningu nic nie zostawia).
  const persist = () => {
    const touched = items.some((item) => (item.note && item.note !== item.carriedNote) || item.blockResult || item.sets.some((x) => x.done || x.weight || x.reps || x.time || x.distance))
      || (free && items.length) || $('#wk-notes').value.trim();
    if (!touched) return writeDraft(draftKey, null);
    const title = free ? ($('#wk-title').value.trim() || FREE_WORKOUT) : [workout.plan_name, workout.day].filter(Boolean).join(' · ');
    writeDraft(draftKey, {
      href: location.hash.slice(1),
      label: [client?.full_name, title, formatDate($('#wk-date').value || workout.performed_on)].filter(Boolean).join(' · '),
      title: free ? $('#wk-title').value : undefined,
      performedOn: $('#wk-date').value,
      notes: $('#wk-notes').value,
      items: items.map(({ showNote, targets, groupBlock, ...item }) => item),
    });
  };
  const drawAndSave = () => {
    draw();
    persist();
  };
  draw();
  if (draft) toast('Wróciłeś do rozpoczętego treningu', 'success');
  ['#wk-date', '#wk-notes', '#wk-title'].forEach((id) => $(id)?.addEventListener('input', persist));

  const itemOf = (el) => items[Number(el.closest('[data-item]').dataset.item)];
  const setOf = (el) => itemOf(el).sets[Number(el.closest('[data-set]').dataset.set)];
  // Odhaczenie zatwierdza szare wartości w pustych polach; wpisane ręcznie zostają.
  const confirmGhost = (item, n) => {
    const set = item.sets[n];
    const ghost = ghostOf(item, n);
    if (item.runMode) {
      if (set.distance === '' && ghost.distance != null) set.distance = inputNumber(ghost.distance);
      if (set.time === '' && ghost.clock != null) set.time = ghost.clock;
      return;
    }
    if (set.weight === '' && ghost.weight != null) set.weight = inputNumber(ghost.weight);
    const amountKey = item.timeMode ? 'time' : 'reps';
    if (set[amountKey] === '' && ghost[amountKey] != null) set[amountKey] = String(ghost[amountKey]);
  };

  container.addEventListener('input', (event) => {
    const { k } = event.target.dataset;
    if (k) {
      const set = setOf(event.target);
      set[k] = event.target.value;
      const paceCell = event.target.closest('tr')?.querySelector('[data-pace]');
      if (paceCell) paceCell.textContent = paceOf(set);
    }
    if ('note' in event.target.dataset) itemOf(event.target).note = event.target.value;
    if ('blockResult' in event.target.dataset) itemOf(event.target).blockResult = event.target.value;
    persist();
  });

  container.addEventListener('change', (event) => {
    const item = itemOf(event.target);
    const { dataset } = event.target;
    if ('timeMode' in dataset) {
      item.timeMode = event.target.checked;
      if (item.timeMode) item.runMode = false;
    } else if ('runMode' in dataset) {
      item.runMode = event.target.checked;
      if (item.runMode) item.timeMode = false;
      // Czas biegu wpisuje się jako mm:ss – sekundy z trybu „na czas” nie pasują.
      item.sets.forEach((x) => { x.time = ''; });
    } else if ('join' in dataset) {
      item.joined = event.target.checked;
      if (item.joined) item.block = null;
      assignBlocks();
    } else if ('wkBlockType' in dataset) {
      item.block = defaultBlock(event.target.value);
      assignBlocks();
    } else if (dataset.blockParam) {
      item.block[dataset.blockParam] = event.target.value.trim();
      assignBlocks();
    } else {
      return;
    }
    drawAndSave();
  });

  container.addEventListener('click', async (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const index = Number(button.closest('[data-item]').dataset.item);
    const item = items[index];
    if ('toLibrary' in button.dataset) {
      // Ćwiczenie wpisane z ręki trafia do bazy trenera (zdjęcie lub film można dodać później).
      button.disabled = true;
      try {
        const id = await api.saveExercise({ name: item.name, category: '', description: '', video_url: '', is_public: false });
        library.push(await api.getExercise(id));
        item.exercise_id = id;
        toast(`Dodano „${item.name}” do bazy ćwiczeń – zdjęcie lub film dodasz w zakładce Ćwiczenia`, 'success');
      } catch (error) {
        toast(error.message, 'error');
        button.disabled = false;
        return;
      }
    } else if ('done' in button.dataset) {
      const set = setOf(button);
      set.done = !set.done;
      if (set.done) confirmGhost(item, Number(button.closest('[data-set]').dataset.set));
    } else if ('blockDone' in button.dataset) {
      // Cały blok: lider i dołączone ćwiczenia.
      const done = !item.sets[0].done;
      for (let k = index; k < items.length && (k === index || items[k].joined); k += 1) {
        items[k].sets[0].done = done;
        if (done) confirmGhost(items[k], 0);
      }
    } else if ('addSet' in button.dataset) {
      item.sets.push(blankSet());
    } else if ('removeSet' in button.dataset) {
      item.sets.pop();
    } else if ('toggleNote' in button.dataset) {
      item.showNote = !item.showNote;
    } else if ('removeItem' in button.dataset) {
      if (item.sets.some((x) => x.weight || x.reps || x.time || x.distance) && !confirm(`Usunąć „${item.name}” z tego treningu?`)) return;
      const [removed] = items.splice(index, 1);
      // Usunięto pierwsze ćwiczenie grupy – następne dołączone przejmuje jego rolę (i format bloku).
      if (!removed.joined && items[index]?.joined) Object.assign(items[index], { joined: false, block: removed.block });
      assignBlocks();
    } else {
      return;
    }
    drawAndSave();
  });

  // Dodawanie ćwiczenia w trakcie treningu (trening dowolny albo coś spoza planu).
  const addExercise = () => {
    const input = $('#wk-add-name');
    const name = input.value.trim();
    if (!name) return input.focus();
    const lib = library.find((e) => normalize(e.name) === normalize(name));
    const prev = previous.get(normalize(name));
    const groups = items.filter((x) => !x.joined).length;
    const item = {
      name: lib?.name ?? name, exercise_id: lib?.id ?? null, label: letterFor(groups), joined: false,
      note: stickyNote(lib?.name ?? name)?.note ?? '', carriedNote: stickyNote(lib?.name ?? name)?.note ?? '',
      sets: Array.from({ length: Math.min(prev?.sets.length || 3, MAX_SETS) }, blankSet), block: null, blockResult: '',
    };
    prepare(item);
    items.push(item);
    assignBlocks();
    input.value = '';
    drawAndSave();
    container.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  $('#wk-add').addEventListener('click', addExercise);
  // „+” w podglądzie ostatnich treningów dodaje to samo ćwiczenie do bieżącego treningu.
  $('#wk-recent').addEventListener('click', (event) => {
    const repeat = event.target.closest('[data-repeat-workout]');
    if (repeat) {
      // Cały trening z podglądu: dokładamy jego ćwiczenia (z superseriami i blokami) na koniec.
      const added = itemsFromWorkout(repeat.dataset.repeatWorkout);
      added.forEach(prepare);
      items.push(...added);
      assignBlocks();
      const title = allSets.find((x) => x.workout_id === repeat.dataset.repeatWorkout)?.day;
      if (free && title && ['', FREE_WORKOUT].includes($('#wk-title').value.trim())) $('#wk-title').value = title;
      drawAndSave();
      $('#wk-recent').open = false;
      toast(`Dodano ${added.length} ${plural(added.length, 'ćwiczenie', 'ćwiczenia', 'ćwiczeń')}`, 'success');
      return;
    }
    const button = event.target.closest('[data-copy-exercise]');
    if (!button) return;
    $('#wk-add-name').value = button.dataset.copyExercise;
    addExercise();
    toast(`Dodano: ${button.dataset.copyExercise}`, 'success');
  });
  $('#wk-discard')?.addEventListener('click', () => {
    if (!confirm('Odrzucić ten trening? Wpisane serie zostaną usunięte.')) return;
    writeDraft(draftKey, null);
    ctx.go(backTo);
  });
  $('#wk-add-name').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      addExercise();
    }
  });

  $('#wk-save').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const performedOn = $('#wk-date').value;
    if (!performedOn) return toast('Podaj datę treningu.', 'error');
    const title = free ? ($('#wk-title').value.trim() || FREE_WORKOUT) : workout.day;
    let sets;
    try {
      sets = collectSets(items);
    } catch (error) {
      return toast(error.message, 'error');
    }
    button.disabled = true;
    try {
      const id = await api.saveWorkout({
        ...workout, id: existing?.workout.id, day: title, performed_on: performedOn, notes: $('#wk-notes').value.trim(),
      }, sets);
      writeDraft(draftKey, null);
      // Podopieczny zapisał nowy trening – trener dostaje powiadomienie.
      if (!existing && me.role === 'client' && me.coach_id) {
        notify([me.coach_id], `${me.full_name} zapisał(a) trening`, `${title} · ${formatDate(performedOn)}`, `#/workout/${id}`);
      }
      if (passOption && $('#wk-use-pass')?.checked) {
        try {
          await api.addPassUse(passOption.pass.id, performedOn, id);
          notifyAfterUse(passOption);
          toast(`Trening zapisany. ${afterUseMessage(passOption)}`, passOption.status.left <= 2 ? 'error' : 'success');
        } catch (error) {
          toast(`Trening zapisany, ale nie udało się odbić karnetu: ${error.message}`, 'error');
        }
        return ctx.go(`/workout/${id}`);
      }
      toast('Trening zapisany', 'success');
      ctx.go(`/workout/${id}`);
    } catch (error) {
      toast(error.message, 'error');
      button.disabled = false;
    }
  });
}

// Zamienia stan formularza na serie do zapisu. Puste serie są pomijane.
function collectSets(items) {
  const sets = [];
  items.forEach((item, position) => {
    const kept = [];
    item.sets.forEach((set) => {
      if (item.runMode) {
        const km = toNumber(set.distance);
        const seconds = parseClock(set.time);
        if (set.distance.trim() !== '' && (km == null || km < 0)) throw new Error(`${item.name}: niepoprawny dystans (w km, np. 5 albo 0,4).`);
        if (Number.isNaN(seconds) || seconds < 0) throw new Error(`${item.name}: czas biegu wpisz jako mm:ss, np. 25:30.`);
        if (km == null && seconds == null && !set.done) return;
        kept.push({
          weight: null, reps: null, duration_s: seconds, done: set.done,
          ...(km != null ? { distance_m: Math.round(km * 1000 * 10) / 10 } : {}),
        });
        return;
      }
      const weight = toNumber(set.weight);
      const reps = set.reps.trim() === '' ? null : Number(set.reps.trim());
      const time = set.time.trim() === '' ? null : Number(set.time.trim());
      if (set.weight.trim() !== '' && (weight == null || weight < 0)) throw new Error(`${item.name}: niepoprawny ciężar.`);
      if (reps != null && (!Number.isInteger(reps) || reps < 0)) throw new Error(`${item.name}: liczba powtórzeń musi być liczbą całkowitą.`);
      if (time != null && (!Number.isInteger(time) || time < 0)) throw new Error(`${item.name}: czas podaj w pełnych sekundach.`);
      if (weight == null && reps == null && time == null && !set.done) return;
      kept.push({ weight, reps, duration_s: time, done: set.done });
    });
    const note = item.note.trim();
    const blockResult = (item.blockResult ?? '').trim();
    const isLeader = item.groupBlock && !item.joined;
    // Sama przeniesiona, niezmieniona notatka nie tworzy wpisu – ćwiczenia nie robiono.
    const ownNote = note && note !== (item.carriedNote ?? '').trim();
    if (!kept.length && (ownNote || (isLeader && blockResult))) kept.push({ weight: null, reps: null, duration_s: null, done: false });
    kept.forEach((set, n) => sets.push({
      position, label: item.label ?? '', exercise_name: item.name, exercise_id: item.exercise_id ?? null,
      set_number: n + 1, ...set, note: n === 0 ? note : '',
      // Pola bloku tylko przy pierwszym ćwiczeniu bloku (bez bloków zapis działa też przed migracją 008).
      ...(isLeader && n === 0 ? { block: item.groupBlock, block_result: blockResult } : {}),
    }));
  });
  if (!sets.length) throw new Error('Wpisz lub zaznacz przynajmniej jedną serię.');
  return sets;
}

// ============================================================
// Podsumowanie treningu
// ============================================================

export async function viewWorkout(ctx, id) {
  const { me } = ctx;
  const data = await api.getWorkout(id);
  if (!data) return ctx.viewNotFound();
  const { workout, sets } = data;
  const isCoach = me.role === 'coach';

  const groups = [];
  for (const set of sets) {
    if (groups.at(-1)?.position !== set.position) {
      groups.push({ position: set.position, name: set.exercise_name, label: set.label, note: '', sets: [], block: null, result: '' });
    }
    const group = groups.at(-1);
    if (set.note) group.note = set.note;
    if (set.block?.type) group.block = set.block;
    if (set.block_result) group.result = set.block_result;
    if (set.weight != null || set.reps != null || set.duration_s != null || set.distance_m != null || set.done) group.sets.push(set);
  }
  const volume = volumeOf(sets);
  const setCount = sets.filter((s) => s.weight != null || s.reps != null || s.duration_s != null || s.distance_m != null || s.done).length;
  const runKm = sets.reduce((sum, s) => sum + (Number(s.distance_m) || 0), 0) / 1000;

  ctx.renderShell({
    title: workout.day || 'Trening',
    back: isCoach ? `/client/${workout.client_id}?tab=workouts` : '/',
    nav: isCoach ? 'clients' : 'plans',
    body: html`
      <section class="card">
        <p class="muted small">${formatDate(workout.performed_on)}${workout.plan_name ? html` · ${workout.plan_name}` : ''}</p>
        <div class="wk-stats">
          <div><span class="stat">${groups.length}</span><span class="muted small">${plural(groups.length, 'ćwiczenie', 'ćwiczenia', 'ćwiczeń')}</span></div>
          <div><span class="stat">${setCount}</span><span class="muted small">${plural(setCount, 'seria', 'serie', 'serii')}</span></div>
          ${volume ? html`<div><span class="stat">${formatNumber(volume, 0)}</span><span class="muted small">kg objętości</span></div>` : ''}
          ${runKm ? html`<div><span class="stat">${formatNumber(runKm, 2)}</span><span class="muted small">km biegu</span></div>` : ''}
        </div>
        ${workout.notes ? html`<p class="pre-line">${workout.notes}</p>` : ''}
      </section>
      <ol class="card exercises">${groups.map((g) => html`
        ${g.block ? html`<li class="superset block block-summary">
          <p class="superset-head">${icons.link} ${blockTitle(g.block)}</p>
          <p class="block-score">${blockResultLabel(g.block)}: <strong>${g.result || '–'}</strong></p>
        </li>` : ''}
        <li>
          <div class="ex-row">
            ${g.label ? html`<span class="ex-label">${g.label}</span>` : ''}
            <span class="ex-text"><strong>${g.name}</strong>
              ${g.sets.length ? html`<span class="wk-sets">${g.sets.map((s) => html`<span class="${s.done ? '' : 'muted'}">${s.set_number}. ${formatSet(s)}</span>`)}</span>` : ''}
              ${g.note ? html`<span class="muted small">${g.note}</span>` : ''}
            </span>
          </div>
        </li>`)}
      </ol>
      <div class="row gap">
        <a class="btn grow" href="#/workout/${workout.id}/edit">${icons.edit} Edytuj</a>
        <button class="btn btn-outline danger" id="delete-workout">${icons.trash} Usuń</button>
      </div>
      ${workout.plan_id ? html`<a class="btn btn-outline btn-block" href="#/workout/new?plan=${workout.plan_id}&day=${encodeURIComponent(workout.day)}">${icons.play} Powtórz ten trening</a>` : ''}
      ${!workout.plan_id && !workout.plan_name ? html`
        <a class="btn btn-outline btn-block" href="#/workout/new?client=${workout.client_id}&repeat=${workout.id}">${icons.copy} Powtórz ten trening</a>
        <a class="btn btn-ghost btn-block" href="#/workout/new?client=${workout.client_id}">${icons.plus} Nowy ${FREE_WORKOUT.toLowerCase()}</a>` : ''}`,
  });

  $('#delete-workout').addEventListener('click', async () => {
    if (!confirm('Usunąć ten trening?')) return;
    await api.deleteWorkout(workout.id);
    toast('Trening usunięty');
    ctx.go(isCoach ? `/client/${workout.client_id}?tab=workouts` : '/');
  });
}

// Lista treningów (do karty podopiecznego i ekranu „Moje plany”).
export function workoutList(workouts, setsByWorkout) {
  return html`<ul class="list card">${workouts.map((w) => {
    const sets = setsByWorkout.get(w.id) ?? [];
    const exercises = new Set(sets.map((s) => s.position)).size;
    const volume = volumeOf(sets);
    return html`<li><a href="#/workout/${w.id}" class="list-item">
      <span class="wk-date-badge"><strong>${formatDate(w.performed_on).slice(0, 2)}</strong>${formatDate(w.performed_on).slice(3, 5)}</span>
      <span class="grow"><strong>${w.day || 'Trening'}</strong>${w.plan_name ? html` · ${w.plan_name}` : ''}<br>
        <span class="muted small">${exercises} ćw.${volume ? ` · ${formatNumber(volume, 0)} kg` : ''}</span></span>
      ${icons.chevron}
    </a></li>`;
  })}</ul>`;
}
