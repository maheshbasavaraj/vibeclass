// server/agents/main-agent.js
// Main Agent — turns a teacher's app goal into 3-8 independent, sprint-sized
// student tasks for the VibeClass static ES-module class app.
// LLM first (strict JSON), keyword-driven heuristic fallback. Never throws for
// an empty goal; always resolves to { tasks, source, note }.

const MIN_TASKS = 3;
const MAX_TASKS = 8;

export const POINTS = Object.freeze({ easy: 10, medium: 20, hard: 30 });
const DIFFICULTIES = new Set(['easy', 'medium', 'hard']);

// ---------------------------------------------------------------------------
// Lazy access to ./llm.js (owned by another module). Using a dynamic import
// keeps the heuristic paths usable even while llm.js is absent/broken.
// ---------------------------------------------------------------------------
let llmModule;
export async function getLlm() {
  if (llmModule !== undefined) return llmModule;
  try {
    const mod = await import('./llm.js');
    llmModule = mod && typeof mod.llmComplete === 'function' && typeof mod.extractJson === 'function' ? mod : null;
  } catch {
    llmModule = null;
  }
  return llmModule;
}

export async function callLlm(mod, { system, user, timeoutMs = 45000, maxTokens = 2500, tier = 'fast' }) {
  try {
    if (typeof mod.llmAvailable === 'function') {
      const ok = await mod.llmAvailable();
      if (!ok) return { ok: false, reason: 'unavailable' };
    }
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  try {
    const text = await mod.llmComplete({ system, user, timeoutMs, maxTokens, tier });
    if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'empty' };
    return { ok: true, text };
  } catch (err) {
    return { ok: false, reason: 'error', error: err && err.message ? String(err.message) : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Small text / slug utilities (shared with manager-agent.js)
// ---------------------------------------------------------------------------
export function cleanText(value, max = 500) {
  if (typeof value !== 'string') return '';
  const flat = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= max) return flat;
  return flat.slice(0, max).trim();
}

export function slugify(input) {
  let s = String(input ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  s = s
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length > 48) s = s.slice(0, 48).replace(/-+$/g, '');
  if (!s) return '';
  if (/^[0-9]/.test(s)) s = `f-${s}`;
  return s;
}

export function allowedFilesFor(slug) {
  return [`src/features/${slug}*.js`, `src/features/${slug}*.css`, `test/${slug}*.test.mjs`];
}

export function collectTakenSlugs(existingTasks) {
  const set = new Set();
  const list = Array.isArray(existingTasks) ? existingTasks : [];
  for (const t of list) {
    if (!t) continue;
    if (typeof t === 'string') {
      const s = slugify(t);
      if (s) set.add(s);
      continue;
    }
    if (typeof t === 'object') {
      if (typeof t.branch === 'string' && t.branch.trim()) {
        const s = slugify(t.branch.trim().replace(/^task-\d+-/i, ''));
        if (s) set.add(s);
      }
      if (typeof t.slug === 'string') {
        const s = slugify(t.slug);
        if (s) set.add(s);
      }
      if (typeof t.title === 'string') {
        const s = slugify(t.title);
        if (s) set.add(s);
      }
      for (const f of Array.isArray(t.allowedFiles) ? t.allowedFiles : []) {
        const m = /src\/features\/([a-z0-9-]+?)(?:\*|\.js)/i.exec(String(f));
        if (m) {
          const s = slugify(m[1]);
          if (s) set.add(s);
        }
      }
    }
  }
  return set;
}

function toAcceptance(value) {
  let arr = [];
  if (typeof value === 'string') arr = value.split(/\r?\n|;\s*/);
  else if (Array.isArray(value)) {
    arr = value.flatMap((x) => {
      if (typeof x === 'string') return [x];
      if (x && typeof x === 'object' && typeof x.text === 'string') return [x.text];
      return [];
    });
  }
  const out = [];
  for (const item of arr) {
    const s = cleanText(item, 220);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 5) break;
  }
  return out;
}

function defaultAcceptance(title) {
  return [
    `The "${title}" feature renders its UI in the app and does not throw.`,
    'Pure logic functions are exported and covered by a node:test file matching the allowed test glob.',
    'build.mjs and node --test pass; the module exports id, title and mount(root).',
  ];
}

function normDifficulty(difficulty, points) {
  const d = String(difficulty ?? '').trim().toLowerCase();
  if (DIFFICULTIES.has(d)) return d;
  const p = Number(points);
  if (Number.isFinite(p)) {
    if (p >= 30) return 'hard';
    if (p >= 20) return 'medium';
    if (p > 0) return 'easy';
  }
  return 'easy';
}

// Validate/sanitize one LLM-proposed task. Returns null when unusable or when
// its slug would collide with `taken`. On success the slug is added to `taken`.
export function sanitizeLlmTask(raw, taken = new Set()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = cleanText(raw.title, 80);
  if (!title) return null;
  const description = cleanText(raw.description, 700);
  if (!description) return null;
  let acceptance = toAcceptance(raw.acceptance);
  if (!acceptance.length) acceptance = defaultAcceptance(title);
  const difficulty = normDifficulty(raw.difficulty, raw.points);

  const rawSlug = typeof raw.slug === 'string' ? raw.slug.trim().toLowerCase() : '';
  let base = rawSlug && /^[a-z][a-z0-9-]*$/.test(rawSlug) ? rawSlug : slugify(title);
  base = slugify(base);
  if (!base) return null;
  if (taken.has(base)) return null;
  taken.add(base);

  return {
    title,
    description,
    acceptance,
    allowedFiles: allowedFilesFor(base),
    points: POINTS[difficulty],
    difficulty,
  };
}

// ---------------------------------------------------------------------------
// Heuristic task templates (keyword driven)
// ---------------------------------------------------------------------------
const TEMPLATES = [
  {
    key: 'todo',
    words: ['todo', 'to-do', 'to do', 'todo list', 'task list', 'checklist', 'shopping list', 'grocery list', 'groceries', 'chores', 'wishlist', 'bucket list'],
    title: 'Todo List',
    difficulty: 'easy',
    description:
      'A todo list widget: an input plus Add button appends items, clicking an item toggles its done state, and a Delete button removes it. All list operations live in exported pure functions so they can be unit-tested.',
    acceptance: [
      'Adding a non-empty item shows it in the list; whitespace-only input is ignored.',
      'Clicking an item toggles its done state and its Delete button removes it from the list.',
      'Pure helpers such as addTodo, toggleTodo and removeTodo are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the widget, the module exports id, title and mount, and build + node --test pass.',
    ],
  },
  {
    key: 'counter',
    words: ['counter', 'count', 'tally', 'clicker', 'clicks', 'increment', 'tally counter'],
    title: 'Counter Widget',
    difficulty: 'easy',
    description:
      'A counter widget: a big number with +1, -1 and Reset buttons and a step selector (1, 5, 10) so the class can tally anything. Counter math lives in exported pure functions.',
    acceptance: [
      'Clicking +1, -1 and Reset updates the displayed count correctly.',
      'Changing the step size changes how far +1 and -1 move the count.',
      'Pure helpers (e.g. applyStep, clampCount) are exported and covered in test/<slug>.test.mjs.',
      'mount(root) renders the widget with no network calls and build + node --test pass.',
    ],
  },
  {
    key: 'quiz',
    words: ['quiz', 'mcq', 'trivia', 'flashcard', 'flashcards', 'question', 'questions', 'exam', 'multiple choice', 'multiple-choice'],
    title: 'Quiz Card',
    difficulty: 'medium',
    description:
      'A multiple-choice quiz card: shows one question at a time with answer buttons, gives instant right/wrong feedback, tracks the score, and ends with a result screen and Restart button. Questions and scoring are exported pure functions.',
    acceptance: [
      'Selecting an answer highlights whether it was right and moves on to the next question.',
      'The score increases for each correct answer and a final result appears after the last question.',
      'Pure helpers (e.g. scoreAnswer, nextQuestion) are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the quiz; no network calls and no imports from other app files.',
    ],
  },
  {
    key: 'poll',
    words: ['poll', 'vote', 'voting', 'survey', 'election', 'ballot'],
    title: 'Live Poll',
    difficulty: 'medium',
    description:
      'A poll widget: shows a question with 3-4 options, lets the viewer cast one vote, then renders percentage bars and a Reset button. Vote tallying and percentage math are exported pure functions.',
    acceptance: [
      'Clicking an option records one vote, shows percentage bars and disables further voting until Reset.',
      'Percentages add up to 100% and zero votes render 0% bars without NaN.',
      'Pure helpers (e.g. addVote, tally) are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the poll; no network calls and no imports from other app files.',
    ],
  },
  {
    key: 'timer',
    words: ['timer', 'pomodoro', 'countdown', 'stopwatch', 'focus', 'time-box', 'timebox'],
    title: 'Focus Timer',
    difficulty: 'medium',
    description:
      'A countdown timer widget with preset buttons (1, 5, 10 min), Start/Pause/Reset controls and a mm:ss display that ticks every second and shows "Time is up!" at zero. Time formatting and tick math are exported pure functions.',
    acceptance: [
      'Start counts down once per second, Pause freezes the remaining time, and Reset restores the selected preset.',
      'At 0:00 the display shows 0:00 and a "Time is up!" message appears.',
      'Pure helpers (e.g. formatTime, tick) are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the timer; no network calls and no imports from other app files.',
    ],
  },
  {
    key: 'notes',
    words: ['note', 'notes', 'notepad', 'memo', 'memos', 'journal', 'diary', 'sticky'],
    title: 'Quick Notes',
    difficulty: 'easy',
    description:
      'A quick notes widget: type a note and save it as a card, delete notes you no longer need, and filter the list as you type in a search box. Note create/delete/filter logic lives in exported pure functions.',
    acceptance: [
      'Saving a non-empty note appends a card; empty or whitespace notes are not saved.',
      'Deleting a note removes only that card.',
      'Typing in the search box filters visible notes by case-insensitive substring.',
      'Pure helpers (e.g. addNote, removeNote, filterNotes) are exported and tested in test/<slug>.test.mjs.',
    ],
  },
  {
    key: 'leaderboard',
    words: ['leaderboard', 'ranking', 'rank', 'ranks', 'highscore', 'high score', 'high scores', 'standings', 'scoreboard'],
    title: 'Leaderboard Board',
    difficulty: 'medium',
    description:
      'A leaderboard widget that renders players with scores, sorts them high to low (ties by name), highlights the top three with medals, and lets you add a player and score through a small form. Sorting and medal logic are exported pure functions.',
    acceptance: [
      'Players render sorted by score descending, then name ascending.',
      'The top three rows show gold, silver and bronze medals.',
      'Adding a player via the form inserts it in the correct sorted position.',
      'Pure helpers (e.g. sortPlayers, medalFor) are exported and tested in test/<slug>.test.mjs.',
    ],
  },
  {
    key: 'weather',
    words: ['weather', 'forecast', 'temperature', 'climate'],
    title: 'Weather Card',
    difficulty: 'medium',
    description:
      'A weather-style card widget: pick a city from a small built-in list and see its condition, temperature and 3-day forecast rendered from a local mock data object (no network). Lookup and formatting are exported pure functions.',
    acceptance: [
      "Selecting a city updates the card with that city's condition, temperature and 3-day forecast.",
      'No network requests are made; all data comes from a local mock object.',
      'Pure helpers (e.g. getForecast, formatTemp) are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the card; build + node --test pass.',
    ],
  },
  {
    key: 'gallery',
    words: ['gallery', 'photo', 'photos', 'image', 'images', 'meme', 'memes', 'carousel', 'slideshow', 'album', 'picture', 'pictures'],
    title: 'Photo Gallery',
    difficulty: 'easy',
    description:
      'A gallery widget that shows a grid of colorful CSS-art tiles (no external images), lets you filter by category, and opens a tile in a larger lightbox view with next/previous controls and a caption.',
    acceptance: [
      'All tiles render from a local data array and category buttons show only matching tiles.',
      'Clicking a tile opens the lightbox with its caption; next/previous buttons cycle through tiles.',
      'Pure helpers (e.g. filterItems, nextIndex) are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the gallery with no external image URLs and no network calls.',
    ],
  },
  {
    key: 'calculator',
    words: ['calculator', 'calculate', 'arithmetic', 'math', 'bmi', 'budget', 'expense', 'expenses', 'bill', 'split bill', 'tip', 'spending'],
    title: 'Tip Calculator',
    difficulty: 'easy',
    description:
      'A tip-splitting calculator: enter a bill amount, choose a tip percentage and a number of people, and see tip, total and per-person amounts update live, with a Reset button and friendly validation for bad input.',
    acceptance: [
      'Entering a bill, tip % and people count shows correct tip, total and per-person values rounded to 2 decimals.',
      'Empty or invalid input shows a helpful message instead of NaN.',
      'Pure helpers (e.g. computeSplit) are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the calculator; no network calls.',
    ],
  },
  {
    key: 'converter',
    words: ['converter', 'convert', 'conversion', 'unit', 'units', 'currency', 'km', 'miles', 'celsius', 'fahrenheit', 'kg', 'pounds', 'metric', 'length', 'weight'],
    title: 'Unit Converter',
    difficulty: 'medium',
    description:
      'A unit converter widget with category tabs (length, weight, temperature), from/to unit dropdowns and live conversion as you type. Conversion factors and formulas are exported pure functions.',
    acceptance: [
      'Switching category updates the unit dropdowns and converts correctly (e.g. 1 km = 0.621 mi, 0 C = 32 F).',
      'Typing a value converts immediately to the other unit; clearing the input shows an empty result rather than NaN.',
      'Pure helpers (e.g. convert, unitsFor) are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the converter; no network calls.',
    ],
  },
  {
    key: 'random-picker',
    words: ['picker', 'random', 'spinner', 'wheel', 'roulette', 'choose', 'chooser', 'pick a', 'pick one', 'name picker', 'shout-out', 'shoutout'],
    title: 'Random Picker',
    difficulty: 'easy',
    description:
      'A random picker: type or paste options (one per line), click Pick and one is highlighted after a short shuffle, with a "Remove picked" toggle so nobody is chosen twice. Picking is an exported pure function that accepts an injected rng for tests.',
    acceptance: [
      'Pick highlights exactly one entry from the current options.',
      'With Remove picked on, the chosen entry is excluded from the next pick until Reset.',
      'Pure helpers (e.g. pickOne, parseOptions) are exported and tested in test/<slug>.test.mjs with a stub rng.',
      'mount(root) renders the picker; no network calls.',
    ],
  },
  {
    key: 'streak-habit',
    words: ['habit', 'habits', 'streak', 'streaks', 'tracker', 'track', 'daily', 'routine', 'check-in', 'checkin', 'goal', 'goals'],
    title: 'Habit Streak Tracker',
    difficulty: 'medium',
    description:
      'A habit streak tracker: add daily habits, tick them off for the current day, and see current and best streaks with a "Next day" button to simulate resets. Date math and streak calculation are exported pure functions.',
    acceptance: [
      'Ticking a habit today marks it done and increments its current streak.',
      'Advancing the day without ticking resets the current streak to 0 while the best streak is kept.',
      'Pure helpers (e.g. markDone, currentStreak) are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the tracker; no network calls.',
    ],
  },
  {
    key: 'search-filter',
    words: ['search', 'filter', 'filters', 'sort', 'sortable', 'directory', 'catalog', 'catalogue', 'menu', 'inventory', 'browse', 'library'],
    title: 'Search & Filter List',
    difficulty: 'medium',
    description:
      'A browsable list widget: a search box, category chips and a sort dropdown filter a local array of items and show a result count plus a friendly empty state. Filtering and sorting are exported pure functions.',
    acceptance: [
      'Typing in the search box filters items case-insensitively by name and updates the result count.',
      'Category chips and the sort dropdown combine with the search text, and an empty state appears when nothing matches.',
      'Pure helpers (e.g. applyFilters, sortItems) are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the list; no network calls.',
    ],
  },
  {
    key: 'mood',
    words: ['mood', 'feeling', 'feelings', 'emoji', 'emojis', 'wellness', 'check in', 'how are you', 'reflection'],
    title: 'Mood Check-in',
    difficulty: 'easy',
    description:
      'A mood check-in widget: five emoji buttons let the viewer pick how they feel, saves the pick with an optional short note, and shows how many picks each mood got with a Reset button.',
    acceptance: [
      'Clicking a mood button records that mood and adds a note card when text was entered.',
      'Per-mood summary counts update after every check-in and Reset clears them.',
      'Pure helpers (e.g. addCheckin, summarize) are exported and tested in test/<slug>.test.mjs.',
      'mount(root) renders the widget; no network calls.',
    ],
  },
];

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'for', 'with', 'in', 'on', 'at', 'by', 'from', 'that', 'this', 'these', 'those',
  'is', 'are', 'be', 'it', 'its', 'our', 'my', 'we', 'i', 'you', 'they', 'students', 'student', 'class', 'classroom',
  'teacher', 'app', 'apps', 'application', 'website', 'site', 'web', 'page', 'build', 'make', 'create', 'simple', 'fun',
  'cool', 'small', 'little', 'using', 'use', 'javascript', 'js', 'html', 'css', 'zero', 'dependency', 'dependencies',
  'vibe', 'coding', 'code', 'project', 'everyone', 'all', 'can', 'should', 'will', 'need', 'needs', 'want', 'wants',
  'help', 'helps', 'into', 'as', 'so', 'but', 'not', 'no', 'yes', 'about', 'where', 'which', 'who', 'how', 'what',
  'when', 'also', 'just', 'like', 'very', 'more', 'most', 'one', 'two', 'some', 'any', 'each', 'per', 'via', 'than',
  'then', 'there', 'their', 'they', 'them', 'has', 'have', 'had', 'do', 'does', 'did', 'new', 'get', 'let', 'lets',
]);

function titleCase(word) {
  return word ? word[0].toUpperCase() + word.slice(1) : word;
}

export function topicFromGoal(goal) {
  const words = String(goal ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]+/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, ''))
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
  const picked = [];
  for (const w of words) {
    if (!picked.includes(w)) picked.push(w);
    if (picked.length >= 3) break;
  }
  if (!picked.length) return 'Class';
  return picked.map(titleCase).join(' ');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scoreTemplate(tpl, goalLower) {
  let score = 0;
  for (const w of tpl.words) {
    if (w.includes(' ') || w.includes('-')) {
      if (goalLower.includes(w)) score += 2;
    } else if (new RegExp(`(^|[^a-z0-9])${escapeRegExp(w)}([^a-z0-9]|$)`).test(goalLower)) {
      score += 1;
    }
  }
  return score;
}

function expansionTemplates(topic) {
  const tl = topic;
  const low = topic.toLowerCase();
  return [
    {
      key: 'exp-stats',
      title: `${tl} Stats`,
      difficulty: 'easy',
      description: `A stats dashboard widget for ${low}: shows 3-4 headline numbers and proportional bar meters computed from a local data array, with a Refresh button that re-renders the numbers. Aggregation and formatting live in exported pure functions.`,
      acceptance: [
        'Headline numbers and bar values match the local data array and update on Refresh.',
        'Bar meters scale proportionally to the largest value and handle an empty data array without NaN.',
        'Pure helpers (e.g. summarize, formatNumber) are exported and tested in test/<slug>.test.mjs.',
        'mount(root) renders the widget; no network calls and no imports from other app files.',
      ],
    },
    {
      key: 'exp-progress',
      title: `${tl} Progress Meter`,
      difficulty: 'medium',
      description: `A progress meter widget for ${low}: lists milestones with checkboxes, shows a percent-complete bar and a celebratory message at 100%, and lets you add a new milestone inline. Percent and milestone logic are exported pure functions.`,
      acceptance: [
        'Ticking milestones updates the percent-complete bar and label (e.g. 2 of 4 = 50%).',
        'Adding a non-empty milestone appends it unchecked; empty input is ignored.',
        'Pure helpers (e.g. percentDone, addMilestone) are exported and tested in test/<slug>.test.mjs.',
        'mount(root) renders the meter; no network calls.',
      ],
    },
    {
      key: 'exp-search',
      title: `${tl} Search & Filter`,
      difficulty: 'medium',
      description: `A searchable list widget for ${low}: a search box, category chips and a sort dropdown filter a local array of items and show a result count plus an empty state. Filtering and sorting are exported pure functions.`,
      acceptance: [
        'Typing filters items case-insensitively and updates the result count.',
        'Category chips and sort order combine with the search text; an empty state shows when nothing matches.',
        'Pure helpers (e.g. applyFilters, sortItems) are exported and tested in test/<slug>.test.mjs.',
        'mount(root) renders the list; no network calls.',
      ],
    },
    {
      key: 'exp-picker',
      title: `${tl} Random Picker`,
      difficulty: 'easy',
      description: `A random picker for ${low}: enter options one per line, click Pick and one is highlighted after a short shuffle, with a Remove-picked toggle to avoid repeats. Picking logic is a pure exported function that accepts an injected rng for tests.`,
      acceptance: [
        'Pick always returns one of the current options and highlights it in the list.',
        'With Remove picked on, the chosen option is excluded from the next pick until Reset.',
        'Pure helpers (e.g. pickOne, parseOptions) are exported and tested in test/<slug>.test.mjs with a fake rng.',
        'mount(root) renders the picker; no network calls.',
      ],
    },
    {
      key: 'exp-streak',
      title: `${tl} Streak Tracker`,
      difficulty: 'medium',
      description: `A streak tracker for ${low}: add habits or items, tick them off for today, and see current and best streaks with a mock Next-day button to test resets. Streak math lives in exported pure functions.`,
      acceptance: [
        'Ticking an item on the current day increments its current streak and updates the best streak.',
        'Advancing the mock day without ticking resets the current streak to 0 while the best streak is kept.',
        'Pure helpers (e.g. markDone, computeStreak) are exported and tested in test/<slug>.test.mjs.',
        'mount(root) renders the tracker; no network calls.',
      ],
    },
    {
      key: 'exp-favorites',
      title: `${tl} Favorites Board`,
      difficulty: 'easy',
      description: `A favorites board for ${low}: renders cards from a local array, lets you heart or unheart each one, filter to favorites only, and shows a favorites count. Toggling and filtering are exported pure functions.`,
      acceptance: [
        "Clicking the heart toggles a card's favorite state and updates the favorites count.",
        'The Show-favorites-only toggle filters the board to hearted cards and shows an empty state when none are selected.',
        'Pure helpers (e.g. toggleFavorite, filterFavorites) are exported and tested in test/<slug>.test.mjs.',
        'mount(root) renders the board; no network calls.',
      ],
    },
  ];
}

function existingFeatureKeys(repoFiles) {
  const set = new Set();
  const files = Array.isArray(repoFiles)
    ? repoFiles
    : typeof repoFiles === 'string'
      ? repoFiles.split(/\r?\n/)
      : [];
  for (const f of files) {
    const p = typeof f === 'string' ? f : (f && (f.path || f.file || f.name)) || '';
    const m = /src\/features\/([a-z0-9-]+)\.js/i.exec(String(p));
    if (m) set.add(m[1].toLowerCase());
  }
  return set;
}

function materializeTemplate(tpl, slug) {
  const sub = (s) => String(s).split('<slug>').join(slug);
  return {
    title: tpl.title,
    description: sub(tpl.description),
    acceptance: tpl.acceptance.map(sub),
    allowedFiles: allowedFilesFor(slug),
    points: POINTS[tpl.difficulty],
    difficulty: tpl.difficulty,
  };
}

// Deterministic keyword-template task builder. Skips templates whose slug
// collides with `taken` (existing tasks) or whose feature file already exists.
export function buildHeuristicTasks({ goal = '', target = 3, taken = new Set(), repoFiles = [] } = {}) {
  const goalLower = String(goal || '').toLowerCase();
  const used = new Set(taken);
  const featureKeys = existingFeatureKeys(repoFiles);
  const want = Math.max(1, Math.min(MAX_TASKS, Math.trunc(Number(target) || MIN_TASKS)));
  const scored = TEMPLATES.map((tpl, i) => ({ tpl, i, score: scoreTemplate(tpl, goalLower) }));
  const matched = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((s) => s.tpl);
  const expansions = expansionTemplates(topicFromGoal(goal));
  const rest = TEMPLATES.filter((tpl) => !matched.includes(tpl));

  const out = [];
  const tryAdd = (tpl) => {
    if (out.length >= want) return;
    const base = slugify(tpl.title);
    if (!base || used.has(base)) return;
    if (tpl.key && featureKeys.has(tpl.key)) return;
    used.add(base);
    out.push(materializeTemplate(tpl, base));
  };

  for (const tpl of matched) tryAdd(tpl);
  for (const tpl of expansions) tryAdd(tpl);
  for (const tpl of rest) {
    if (out.length >= want) break;
    tryAdd(tpl);
  }
  return out;
}

// ---------------------------------------------------------------------------
// LLM prompts
// ---------------------------------------------------------------------------
const MAIN_SYSTEM_PROMPT = `You are the Main Agent of VibeClass, a classroom vibe-coding platform. You turn a teacher's app goal into small, independent coding tasks that students build in parallel, one feature each, during 10-minute sprints.

CLASS APP RULES (zero-dependency static ES-module web app, built by a small script):
- Each task adds ONE feature module: src/features/<slug>.js (may split helpers into src/features/<slug>-*.js), optional styles src/features/<slug>.css (the build concatenates feature CSS), optional tests test/<slug>.test.mjs using node:test.
- Feature module contract: export const id = '<slug>' (kebab-case); export const title = '<Title>'; export function mount(root) renders the UI into root using vanilla DOM only; pure logic must be exported as plain functions so node:test can import the module; no network/CDN/external assets, no top-level await, no DOM access outside mount, no imports from other features or src/main.js.
- Students may only touch their task's allowedFiles: ["src/features/<slug>*.js","src/features/<slug>*.css","test/<slug>*.test.mjs"]. Never index.html, src/main.js, scripts/*, package.json, AGENTS.md, vibe.mjs.
- Tasks must be independent (no task depends on another), small enough for one student in one sprint, and together build toward the goal.

Return ONLY a strict JSON array (no markdown fences, no commentary) of 3-8 task objects in this exact shape:
[{"title":"...","description":"...","acceptance":["..."],"allowedFiles":["src/features/<slug>*.js","src/features/<slug>*.css","test/<slug>*.test.mjs"],"points":10,"difficulty":"easy"}]

Rules for every task:
- title: unique, descriptive, max 8 words. The slug is the kebab-case of the title.
- description: 2-3 concrete sentences: what the UI shows and what the exported pure functions do.
- acceptance: 2-4 specific, testable criteria (observable behaviour, not vague quality).
- difficulty: "easy" (points 10), "medium" (points 20) or "hard" (points 30); points MUST match difficulty.
- allowedFiles MUST use that task's slug in all three patterns above.
- Do not duplicate existing tasks or features already in the repo. Be concise and deterministic; output JSON only.`;

function buildDecomposeUserPrompt({ goalText, target, count, sprint, existing, repoFiles }) {
  const existingTitles = existing
    .map((t) => (t && typeof t === 'object' ? t.title || t.branch : String(t || '')))
    .map((s) => cleanText(s, 80))
    .filter(Boolean)
    .slice(0, 40);
  const files = Array.isArray(repoFiles)
    ? repoFiles.map((f) => (typeof f === 'string' ? f : (f && (f.path || f.name)) || '')).filter(Boolean)
    : typeof repoFiles === 'string'
      ? repoFiles.split(/\r?\n/).filter(Boolean)
      : [];
  const featureFiles = files.filter((f) => /src\/features\//.test(f)).slice(0, 15);
  return [
    `App goal: ${goalText}`,
    `Task count to return: ${target} (for ${count} student${count === 1 ? '' : 's'}, sprint ${sprint}).`,
    `Existing tasks (do NOT duplicate these titles, slugs or ideas): ${existingTitles.length ? existingTitles.map((t) => `"${t}"`).join(', ') : 'none'}`,
    `Existing feature files in repo: ${featureFiles.length ? featureFiles.join(', ') : 'none yet'}`,
    'Return the strict JSON array now.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// decomposeGoal
// ---------------------------------------------------------------------------
export async function decomposeGoal({ goal, studentCount, existingTasks, sprintNumber, repoFiles } = {}) {
  const goalText = cleanText(goal, 4000);
  if (!goalText) return { tasks: [], source: 'heuristic', note: 'empty goal' };

  const existing = Array.isArray(existingTasks) ? existingTasks.filter(Boolean) : [];
  const count = Math.max(0, Math.trunc(Number(studentCount) || 0));
  const target = Math.max(MIN_TASKS, Math.min(MAX_TASKS, count + 1));
  const sprint = Number.isFinite(Number(sprintNumber)) && Number(sprintNumber) > 0 ? Math.trunc(Number(sprintNumber)) : 1;
  const taken = collectTakenSlugs(existing);

  const llmTasks = [];
  let llmNote = 'LLM unavailable';
  const mod = await getLlm();
  if (mod) {
    const res = await callLlm(mod, {
      system: MAIN_SYSTEM_PROMPT,
      user: buildDecomposeUserPrompt({ goalText, target, count, sprint, existing, repoFiles }),
      timeoutMs: 45000,
      maxTokens: 3000,
    });
    if (res.ok) {
      try {
        const data = mod.extractJson(res.text);
        const rawTasks = Array.isArray(data)
          ? data
          : data && Array.isArray(data.tasks)
            ? data.tasks
            : data && typeof data === 'object' && data.title
              ? [data]
              : [];
        for (const raw of rawTasks) {
          const t = sanitizeLlmTask(raw, taken);
          if (t) llmTasks.push(t);
          if (llmTasks.length >= target) break;
        }
        llmNote = llmTasks.length
          ? `LLM proposed ${llmTasks.length} task${llmTasks.length === 1 ? '' : 's'}`
          : 'LLM returned no usable tasks';
      } catch {
        llmNote = 'LLM returned invalid JSON';
      }
    } else {
      llmNote = res.reason === 'unavailable' ? 'LLM unavailable' : 'LLM call failed';
    }
  }

  if (llmTasks.length >= MIN_TASKS) {
    return { tasks: llmTasks.slice(0, MAX_TASKS), source: 'llm', note: llmNote };
  }
  if (llmTasks.length > 0) {
    const fill = buildHeuristicTasks({ goal: goalText, target: MIN_TASKS - llmTasks.length, taken, repoFiles });
    return {
      tasks: llmTasks.concat(fill).slice(0, MAX_TASKS),
      source: 'llm',
      note: `${llmNote}; filled ${fill.length} from keyword templates`,
    };
  }
  const tasks = buildHeuristicTasks({ goal: goalText, target, taken, repoFiles });
  return {
    tasks,
    source: 'heuristic',
    note: `${llmNote} — built ${tasks.length} task${tasks.length === 1 ? '' : 's'} from goal keywords`,
  };
}
