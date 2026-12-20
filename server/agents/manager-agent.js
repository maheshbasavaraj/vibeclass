// server/agents/manager-agent.js
// Manager Agent — end-of-sprint review: honest recap, kudos for real students,
// tips from gate rejections, and 2-4 continuation tasks for the session goal.
// LLM first, deterministic heuristic fallback. Always resolves.

import {
  POINTS,
  allowedFilesFor,
  buildHeuristicTasks,
  callLlm,
  cleanText,
  collectTakenSlugs,
  getLlm,
  sanitizeLlmTask,
} from './main-agent.js';

// ---------------------------------------------------------------------------
// Context gathering
// ---------------------------------------------------------------------------
function resolveSprintNumber(state, sprintNumber) {
  const requested = sprintNumber !== undefined && sprintNumber !== null && sprintNumber !== '' ? Number(sprintNumber) : NaN;
  if (Number.isFinite(requested) && requested >= 0) return Math.trunc(requested);
  const n = Number(state && state.session && state.session.sprint ? state.session.sprint.number : 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 1;
}

function sprintWindow(state) {
  const sp = state && state.session && state.session.sprint ? state.session.sprint : {};
  const startedAt = Number(sp.startedAt) > 0 ? Number(sp.startedAt) : null;
  const endsAt = Number(sp.endsAt) > 0 ? Number(sp.endsAt) : null;
  return { startedAt, endsAt };
}

function inSprintTime(ts, window) {
  const t = Number(ts);
  if (!Number.isFinite(t) || !window.startedAt) return false;
  if (t < window.startedAt) return false;
  if (window.endsAt && t > window.endsAt + 3600000) return false;
  return true;
}

function wasMergedInSprint(task, sprint, window) {
  if (!task || task.status !== 'merged' || !task.mergedSha) return false;
  const hist = Array.isArray(task.history) ? task.history : [];
  const mergedEvents = hist.filter((h) => h && h.event === 'merged');
  // 1) merged event timestamp falls inside the sprint's time window
  if (window.startedAt && mergedEvents.length) {
    const latest = mergedEvents[mergedEvents.length - 1];
    if (inSprintTime(latest.ts, window)) return true;
  }
  // 2) merged event explicitly tagged with this sprint number
  if (mergedEvents.some((h) => Number(h.sprint) === sprint)) return true;
  // 3) fallback when no usable timing info exists
  return Number(task.sprint) === sprint;
}

function pushUnique(list, value) {
  if (value && !list.includes(value)) list.push(value);
}

function collectContext(state, sprintNumber) {
  const s = state && typeof state === 'object' ? state : {};
  const session = s.session && typeof s.session === 'object' ? s.session : {};
  const sp = session.sprint && typeof session.sprint === 'object' ? session.sprint : {};
  const students = Object.values(s.students && typeof s.students === 'object' ? s.students : {}).filter(
    (x) => x && typeof x === 'object',
  );
  const byId = new Map();
  const byName = new Map();
  for (const st of students) {
    if (st.id !== undefined && st.id !== null) byId.set(st.id, st);
    if (typeof st.name === 'string' && st.name.trim()) byName.set(st.name.trim().toLowerCase(), st);
  }
  const tasks = Array.isArray(s.tasks) ? s.tasks.filter((t) => t && typeof t === 'object') : [];
  const sprint = resolveSprintNumber(s, sprintNumber);
  const window = sprintWindow(s);
  const merged = tasks.filter((t) => wasMergedInSprint(t, sprint, window));

  const rejectionReasons = [];
  const failedChecks = [];
  for (const t of tasks) {
    const sub = t.submission && typeof t.submission === 'object' ? t.submission : null;
    if (sub && sub.verdict === 'rejected') {
      pushUnique(rejectionReasons, cleanText(sub.reason, 180));
      for (const c of Array.isArray(sub.checks) ? sub.checks : []) {
        if (c && c.ok === false && typeof c.name === 'string' && c.name && c.name !== 'ai-review') {
          const title = cleanText(t.title, 50);
          pushUnique(failedChecks, `${c.name}${title ? ` on "${title}"` : ''}`);
        }
      }
    }
    const hist = Array.isArray(t.history) ? t.history : [];
    if (sub && sub.verdict === 'rejected') continue;
    for (let i = hist.length - 1; i >= 0; i--) {
      const h = hist[i];
      if (!h || h.event !== 'rejected') continue;
      if (window.startedAt && !inSprintTime(h.ts, window)) continue;
      const text = cleanText(h.text, 180).replace(/^rejected[:\s-]+/i, '');
      pushUnique(rejectionReasons, text);
    }
  }

  // Per-student merge tally for this sprint.
  const mergesByStudent = new Map();
  for (const t of merged) {
    let st = byId.get(t.claimedBy);
    if (!st && typeof t.claimedBy === 'string') st = byName.get(t.claimedBy.trim().toLowerCase());
    if (!st) continue;
    const key = st.id !== undefined ? st.id : st.name;
    if (!mergesByStudent.has(key)) mergesByStudent.set(key, { student: st, tasks: [] });
    mergesByStudent.get(key).tasks.push(t);
  }
  const pointsAwarded = merged.reduce((sum, t) => {
    const p = Number(t.points);
    return sum + (Number.isFinite(p) && p > 0 ? Math.trunc(p) : 0);
  }, 0);

  const leaderboard = students
    .map((st) => ({
      id: st.id,
      name: typeof st.name === 'string' ? st.name : String(st.id ?? ''),
      points: Number.isFinite(Number(st.points)) ? Number(st.points) : 0,
      completed: Number.isFinite(Number(st.completed)) ? Number(st.completed) : 0,
      color: st.color || '#888888',
    }))
    .sort((a, b) => b.points - a.points || b.completed - a.completed || a.name.localeCompare(b.name));

  return {
    sprint,
    goal: cleanText(session.goal, 600),
    sessionTitle: cleanText(session.title, 80) || 'VibeClass',
    students,
    byId,
    byName,
    tasks,
    merged,
    pointsAwarded,
    mergesByStudent,
    rejectionReasons,
    failedChecks,
    leaderboard,
    window,
  };
}

// ---------------------------------------------------------------------------
// Heuristic review
// ---------------------------------------------------------------------------
function buildHeuristicReview(ctx) {
  const { sprint, merged, mergesByStudent, pointsAwarded, rejectionReasons, failedChecks, leaderboard } = ctx;
  const n = merged.length;
  const contributors = [...mergesByStudent.values()].sort(
    (a, b) =>
      b.tasks.length - a.tasks.length ||
      b.tasks.reduce((s, t) => s + (Number(t.points) || 0), 0) - a.tasks.reduce((s, t) => s + (Number(t.points) || 0), 0),
  );

  // --- summary (2-4 sentences, energetic but honest)
  const sentences = [];
  if (n > 0) {
    sentences.push(
      `Sprint ${sprint} landed ${n} merged feature${n === 1 ? '' : 's'} from ${contributors.length} student${contributors.length === 1 ? '' : 's'} worth ${pointsAwarded} points.`,
    );
    const highlights = merged
      .slice()
      .sort((a, b) => (Number(b.points) || 0) - (Number(a.points) || 0))
      .slice(0, 2)
      .map((t) => `"${cleanText(t.title, 40)}"`)
      .filter((x) => x !== '""');
    if (highlights.length) sentences.push(`${highlights.join(' and ')} went through the gate and into the live app.`);
  } else {
    sentences.push(`Sprint ${sprint} wrapped with 0 merged features — nothing cleared the gate this round.`);
  }
  if (rejectionReasons.length) {
    sentences.push(
      `${rejectionReasons.length} submission${rejectionReasons.length === 1 ? ' was' : 's were'} sent back for fixes — check the tips, patch it up and push again.`,
    );
  } else if (n > 0) {
    sentences.push('Zero rejections in the gate this round — clean pushes all the way.');
  }
  sentences.push(
    contributors.length
      ? 'Next sprint: grab one of the fresh follow-up tasks below and keep the streak alive!'
      : 'Next sprint: claim one of the starter tasks below and land the first merge!',
  );
  const summary = sentences.slice(0, 4).join(' ');

  // --- kudos from top completers (real student names only)
  const kudos = [];
  for (const entry of contributors.slice(0, 3)) {
    const name = entry.student.name;
    if (typeof name !== 'string' || !name.trim()) continue;
    const pts = entry.tasks.reduce((s, t) => s + (Number(t.points) || 0), 0);
    const firstTitle = cleanText(entry.tasks[0].title, 50);
    const reason =
      entry.tasks.length === 1
        ? `merged "${firstTitle}" (+${pts} pts) and kept the gate green`
        : `merged ${entry.tasks.length} features (+${pts} pts) — starting with "${firstTitle}"`;
    kudos.push({ student: name, reason });
  }
  if (!kudos.length) {
    const top = leaderboard.find((st) => st.points > 0 && st.name.trim());
    if (top) {
      kudos.push({
        student: top.name,
        reason: `leads the leaderboard with ${top.points} pts and ${top.completed} merged feature${top.completed === 1 ? '' : 's'}`,
      });
    }
  }

  // --- tips from gate rejections + failed checks, then generic fillers
  const tips = [];
  for (const reason of rejectionReasons.slice(0, 2)) pushUnique(tips, `Gate feedback: ${reason}`);
  for (const fc of failedChecks.slice(0, 2)) {
    pushUnique(tips, `Gate check failed (${fc}) — run the same checks locally before pushing: node scripts/build.mjs and node --test test/.`);
  }
  const generic = [
    'Run `node scripts/build.mjs` and `node --test test/` locally before every push — the gate runs the same checks.',
    'Start your branch from the latest main (`node vibe.mjs start --task <id>`) so your feature has the newest code.',
    'Keep one task per student at a time and push a small working feature early — a merged easy task beats an unfinished hard one.',
    'Export pure functions for your logic so the node:test file can test it without the DOM.',
  ];
  for (const g of generic) {
    if (tips.length >= 3) break;
    pushUnique(tips, g);
  }

  // --- 2-3 continuation tasks for the goal, not yet covered
  let newTasks = buildHeuristicTasks({
    goal: ctx.goal || ctx.sessionTitle,
    target: 3,
    taken: collectTakenSlugs(ctx.tasks),
    repoFiles: [],
  });
  if (newTasks.length < 2) {
    const extra = buildHeuristicTasks({
      goal: `${ctx.goal || ctx.sessionTitle} bonus feature`,
      target: 3,
      taken: (() => {
        const set = collectTakenSlugs(ctx.tasks);
        for (const t of newTasks) {
          const m = /src\/features\/([a-z0-9-]+?)\*\.js/.exec((t.allowedFiles || [])[0] || '');
          if (m) set.add(m[1]);
        }
        return set;
      })(),
      repoFiles: [],
    });
    newTasks = newTasks.concat(extra).slice(0, 3);
  }

  return { summary, kudos, tips: tips.slice(0, 4), newTasks: newTasks.slice(0, 4) };
}

// ---------------------------------------------------------------------------
// LLM prompts + validation
// ---------------------------------------------------------------------------
const MANAGER_SYSTEM_PROMPT = `You are the Manager Agent of VibeClass, a classroom vibe-coding platform. After each sprint you write a short recap for the class, give kudos to real students, share practical tips, and propose follow-up tasks that continue the session goal.

CLASS APP RULES for new tasks (zero-dependency static ES-module web app):
- Each task adds ONE feature module src/features/<slug>.js (may split helpers into src/features/<slug>-*.js), optional styles src/features/<slug>.css, optional tests test/<slug>.test.mjs using node:test.
- Feature contract: export const id = '<slug>'; export const title = '<Title>'; export function mount(root) renders into root with vanilla DOM only; pure logic exported as plain functions for node:test; no network/CDN/external assets, no top-level await, no DOM access outside mount, no imports from other features or src/main.js.
- allowedFiles MUST be ["src/features/<slug>*.js","src/features/<slug>*.css","test/<slug>*.test.mjs"] where <slug> is the kebab-case of the title. Never index.html, src/main.js, scripts/*, package.json, AGENTS.md, vibe.mjs.
- New tasks must be independent of each other, sprint-sized, unique (no title/slug/idea already used), and must extend the session goal into something not yet built.

Return ONLY a strict JSON object (no markdown fences, no commentary):
{"summary":"...","kudos":[{"student":"<exact student name from the leaderboard>","reason":"..."}],"tips":["..."],"newTasks":[{"title":"...","description":"...","acceptance":["..."],"allowedFiles":["src/features/<slug>*.js","src/features/<slug>*.css","test/<slug>*.test.mjs"],"points":10,"difficulty":"easy"}]}

Rules:
- summary: 2-4 energetic but honest sentences about what happened this sprint (mention real numbers; if nothing merged, say so plainly).
- kudos: 1-4 entries, each naming a REAL student from the leaderboard by their exact name, with a specific reason (what they merged or contributed). Omit if nobody did anything.
- tips: 2-4 short, practical tips for next sprint; base them on the gate rejections when present.
- newTasks: 2-4 tasks continuing the goal, with description (2-3 concrete sentences), 2-4 testable acceptance criteria, difficulty "easy" (points 10) / "medium" (20) / "hard" (30) and points matching difficulty.
Be concise and deterministic; output JSON only.`;

function buildManagerUserPrompt(ctx) {
  const mergedLines = ctx.merged.slice(0, 12).map((t) => {
    let who = 'unknown';
    const st = ctx.byId.get(t.claimedBy) || (typeof t.claimedBy === 'string' ? ctx.byName.get(t.claimedBy.trim().toLowerCase()) : null);
    if (st && st.name) who = st.name;
    const sub = t.submission && typeof t.submission === 'object' ? t.submission : null;
    const attempts = sub && Number(sub.attempt) > 0 ? ` after ${sub.attempt} attempt${sub.attempt === 1 ? '' : 's'}` : '';
    return `- "${cleanText(t.title, 60)}" by ${who} (${Number(t.points) || 0} pts${attempts})`;
  });
  const rejLines = ctx.rejectionReasons.slice(0, 8).map((r) => `- ${r}`);
  const lbLines = ctx.leaderboard.slice(0, 8).map((s) => `${s.name} (${s.points} pts, ${s.completed} merged)`);
  const existingTitles = ctx.tasks
    .map((t) => cleanText(t.title, 60))
    .filter(Boolean)
    .slice(0, 50);
  return [
    `Session goal: ${ctx.goal || '(no goal set — continue the general class app)'}`,
    `Sprint number: ${ctx.sprint}`,
    `Merged this sprint (${ctx.merged.length}): ${mergedLines.length ? `\n${mergedLines.join('\n')}` : 'none'}`,
    `Gate rejections this sprint: ${rejLines.length ? `\n${rejLines.join('\n')}` : 'none'}`,
    `Leaderboard (cumulative): ${lbLines.length ? lbLines.join(', ') : 'no students yet'}`,
    `Existing task titles (do NOT reuse these or their ideas): ${existingTitles.length ? existingTitles.map((t) => `"${t}"`).join(', ') : 'none'}`,
    'Write the recap JSON object now.',
  ].join('\n');
}

function toTipList(value, max = 200) {
  const arr = [];
  const src = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  for (const item of src) {
    const s = cleanText(typeof item === 'string' ? item : item && typeof item === 'object' ? item.text || item.tip : '', max);
    if (s && !arr.includes(s)) arr.push(s);
    if (arr.length >= 4) break;
  }
  return arr;
}

function sanitizeReview(data, ctx, taken) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const summary = cleanText(data.summary, 800);
  if (!summary) return null;
  const out = { summary, kudos: [], tips: [], newTasks: [] };

  for (const k of Array.isArray(data.kudos) ? data.kudos : []) {
    if (!k || typeof k !== 'object') continue;
    const rawName = typeof k.student === 'string' ? k.student.trim() : typeof k.name === 'string' ? k.name.trim() : '';
    let st = rawName ? ctx.byName.get(rawName.toLowerCase()) : null;
    if (!st && k.studentId !== undefined) st = ctx.byId.get(k.studentId);
    const reason = cleanText(k.reason, 160);
    if (!st || typeof st.name !== 'string' || !st.name.trim() || !reason) continue;
    if (out.kudos.some((x) => x.student === st.name)) continue;
    out.kudos.push({ student: st.name, reason });
    if (out.kudos.length >= 4) break;
  }

  out.tips = toTipList(data.tips, 200);

  for (const raw of Array.isArray(data.newTasks) ? data.newTasks : []) {
    const t = sanitizeLlmTask(raw, taken);
    if (t) out.newTasks.push(t);
    if (out.newTasks.length >= 4) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// endOfSprintReview
// ---------------------------------------------------------------------------
export async function endOfSprintReview({ state, sprintNumber } = {}) {
  let heuristic;
  let ctx;
  try {
    ctx = collectContext(state, sprintNumber);
    heuristic = buildHeuristicReview(ctx);
  } catch {
    return {
      summary: 'This sprint wrapped up, and the recap could not read the full session data.',
      kudos: [],
      tips: ['Run `node scripts/build.mjs` and `node --test test/` locally before pushing.'],
      newTasks: [],
      source: 'heuristic',
    };
  }

  let result = { ...heuristic, source: 'heuristic' };
  try {
    const mod = await getLlm();
    if (!mod) return result;
    const res = await callLlm(mod, {
      system: MANAGER_SYSTEM_PROMPT,
      user: buildManagerUserPrompt(ctx),
      timeoutMs: 45000,
      maxTokens: 2400,
    });
    if (!res.ok) return result;

    const data = mod.extractJson(res.text);
    const taken = collectTakenSlugs(ctx.tasks);
    const llm = sanitizeReview(data, ctx, taken);
    if (!llm) return result;

    let newTasks = llm.newTasks;
    if (newTasks.length < 2) {
      const fill = buildHeuristicTasks({
        goal: ctx.goal || ctx.sessionTitle,
        target: 2 - newTasks.length,
        taken,
        repoFiles: [],
      });
      newTasks = newTasks.concat(fill).slice(0, 4);
    }
    if (newTasks.length < 2) newTasks = heuristic.newTasks;

    result = {
      summary: llm.summary,
      kudos: llm.kudos.length ? llm.kudos : heuristic.kudos,
      tips: llm.tips.length ? llm.tips : heuristic.tips,
      newTasks,
      source: 'llm',
    };
    return result;
  } catch {
    return result;
  }
}

// Re-exported for routes that build teacher-created tasks with the same rules.
export { POINTS, allowedFilesFor };
