// server/agents/tester-agent.js — AI review gate. Strict but pragmatic; never throws.
// Provider chain: fast tier -> main tier -> hermes CLI -> heuristic (which provider was
// used is recorded on the result as `provider`).
import { llmAvailable, llmCompleteChain, extractJson } from './llm.js';

const DIFF_LIMIT = 12000;
const PROMPT_LIMIT = 12000;
const TAIL_LIMIT = 1500;

function tail(s, n = TAIL_LIMIT) {
  const t = String(s || '').trim();
  if (!t) return '(none)';
  return t.length > n ? `…${t.slice(-n)}` : t;
}
function cut(s, n = DIFF_LIMIT) {
  const t = String(s || '');
  if (!t) return '(empty diff)';
  if (n <= 0) return '(diff omitted: prompt budget exhausted)';
  return t.length > n ? `${t.slice(0, n)}\n… [diff truncated]` : t;
}
function fileList(changedFiles) {
  return Array.isArray(changedFiles)
    ? changedFiles.map((f) => (typeof f === 'string' ? f : f?.path)).filter(Boolean)
    : [];
}

/**
 * Deterministic fallback review when no LLM is available/working:
 * lists the changed files and whether the deterministic gates (build/tests) passed.
 */
function heuristic(args = {}, note = '') {
  const files = fileList(args.changedFiles);
  const shown = files.slice(0, 6).join(', ');
  const more = files.length > 6 ? ` (+${files.length - 6} more)` : '';
  const bits = [];
  if (files.length) bits.push(`${files.length} file(s) changed: ${shown}${more}`);
  else bits.push('no files listed');
  const testsTxt = String(args.testOut || '');
  const testsOk = /pass(ed)?\b|^# pass \d+/im.test(testsTxt) && !/\bfail(ed|ure)?\b\s*[1-9]/i.test(testsTxt);
  bits.push(testsOk || args.testsOk ? 'tests passed' : 'tests output present');
  const summary = `auto-approved (heuristic${note ? `: ${note}` : ''}) — ${bits.join('; ')}`;
  return {
    decision: 'approve',
    confidence: 0.5,
    summary: summary.slice(0, 500),
    issues: [],
    suggestions: [],
    source: 'heuristic',
    provider: 'heuristic',
  };
}

const SYSTEM_PROMPT = `You are the strict-but-pragmatic code reviewer for a classroom vibe-coding gate.
The deterministic gates (scope, syntax, build, unit tests) ALREADY PASSED. Review the student's submitted diff against the task.

Approve unless there is a REAL blocker:
- an explicit acceptance criterion is unmet
- runtime errors, broken imports/exports, or violations of the feature contract (each feature file must export const id (string, kebab-case), export const title (string), and may export function mount(root); DOM access only inside mount; no external CDN/network; no top-level await)
- unsafe innerHTML / XSS with user-controlled input
- nonsense, empty, or placeholder-only code that does not implement the task
- touching files outside the task's allowed files, or forbidden files

NOT blockers (mark severity "nit" at most): style, formatting, naming, missing bonus features, refactors, test coverage opinions.
Respond with ONLY valid JSON, no prose, in this exact shape:
{"decision":"approve"|"reject","confidence":0.0-1.0,"summary":"one sentence","issues":[{"file":"path","line":0,"severity":"blocker"|"nit","message":"..."}],"suggestions":["..."]}`;

function diffStatLines(args) {
  const stat = Array.isArray(args.diffStat) ? args.diffStat : [];
  const lines = [];
  for (const f of stat) {
    if (!f) continue;
    if (typeof f === 'string') {
      lines.push(`- ${f}`);
      continue;
    }
    const p = f.path || f.file;
    if (!p) continue;
    const added = Number(f.added);
    const deleted = Number(f.deleted);
    const counts = Number.isFinite(added) || Number.isFinite(deleted)
      ? ` (+${Number.isFinite(added) ? added : 0} -${Number.isFinite(deleted) ? deleted : 0})`
      : '';
    lines.push(`- ${p}${counts} [${f.status || 'M'}]`);
  }
  if (!lines.length) {
    for (const f of fileList(args.changedFiles)) lines.push(`- ${f}`);
  }
  return lines.length ? lines.join('\n') : '(none)';
}

/**
 * Build the user prompt with acceptance criteria + diff stat, capped to PROMPT_LIMIT
 * chars in total (the diff gets whatever budget is left after the fixed sections).
 */
export function buildUserPrompt(args) {
  const { task, diff, changedFiles, buildOut, testOut, attempt } = args;
  const acceptance = Array.isArray(task?.acceptance) ? task.acceptance : [];
  const allowed = Array.isArray(task?.allowedFiles) ? task.allowedFiles : [];
  const files = fileList(changedFiles);

  const head = [
    `TASK #${task?.id ?? '?'}: ${task?.title || '(untitled)'}`,
    `Difficulty: ${task?.difficulty || 'n/a'} | Points: ${task?.points ?? 'n/a'} | Attempt: ${attempt ?? 1}`,
    '',
    'DESCRIPTION:',
    String(task?.description || '(none)').slice(0, 2000),
    '',
    'ACCEPTANCE CRITERIA:',
    acceptance.length ? acceptance.map((c, i) => `${i + 1}. ${String(c).slice(0, 400)}`).join('\n') : '(none listed)',
    '',
    'ALLOWED FILES (globs):',
    allowed.length ? allowed.join(', ') : '(any)',
    '',
    'DIFF STAT (changed files):',
    diffStatLines(args),
    '',
    'CHANGED FILES:',
    files.length ? files.join('\n') : '(none)',
    '',
  ].join('\n');

  const tailSection = [
    '',
    'BUILD OUTPUT (tail):',
    tail(buildOut),
    '',
    'TEST OUTPUT (tail):',
    tail(testOut),
    '',
    'Decide: approve or reject (JSON only).',
  ].join('\n');

  const diffHeader = 'DIFF:\n';
  const budget = PROMPT_LIMIT - head.length - tailSection.length - diffHeader.length - 2;
  const diffBody = cut(diff, Math.max(0, Math.min(DIFF_LIMIT, budget)));

  let prompt = `${head}${diffHeader}${diffBody}${tailSection}`;
  if (prompt.length > PROMPT_LIMIT) {
    const marker = '\n… [prompt truncated]';
    prompt = prompt.slice(0, Math.max(0, PROMPT_LIMIT - marker.length)) + marker;
  }
  return prompt;
}

function normalize(parsed, provider = 'llm') {
  const obj = parsed && typeof parsed === 'object' ? parsed : {};
  const decision = obj.decision === 'reject' ? 'reject' : 'approve';
  let confidence = Number(obj.confidence);
  if (!Number.isFinite(confidence)) confidence = decision === 'reject' ? 0.7 : 0.8;
  confidence = Math.max(0, Math.min(1, confidence));

  const issues = Array.isArray(obj.issues)
    ? obj.issues
        .filter((it) => it && typeof it === 'object')
        .map((it) => ({
          file: typeof it.file === 'string' ? it.file : null,
          line: Number.isFinite(Number(it.line)) && Number(it.line) > 0 ? Number(it.line) : null,
          severity: it.severity === 'blocker' ? 'blocker' : 'nit',
          message: String(it.message ?? it.issue ?? it.description ?? '').slice(0, 500),
        }))
        .filter((it) => it.message)
        .slice(0, 20)
    : [];

  const suggestions = Array.isArray(obj.suggestions)
    ? obj.suggestions.map((s) => (typeof s === 'string' ? s : JSON.stringify(s))).filter(Boolean).slice(0, 8)
    : [];

  const summary = String(obj.summary ?? obj.reason ?? '').trim().slice(0, 500)
    || (decision === 'reject' ? 'Changes do not meet the task requirements.' : 'Looks good.');

  return { decision, confidence, summary, issues, suggestions, source: 'llm', provider };
}

/**
 * reviewSubmission({task, diff, changedFiles, diffStat, buildOut, testOut, attempt, testsOk})
 * -> { decision, confidence, summary, issues, suggestions, source, provider }
 * Never throws: falls back to a heuristic approve when every LLM provider is unavailable/fails.
 */
export async function reviewSubmission(args = {}) {
  try {
    const available = await llmAvailable();
    if (!available) return heuristic(args);

    const user = buildUserPrompt(args);
    const { text, provider } = await llmCompleteChain({
      system: SYSTEM_PROMPT,
      user,
      timeoutMs: 60000,
      maxTokens: 900,
    });
    const parsed = extractJson(text);
    return normalize(parsed, provider);
  } catch (e) {
    const out = heuristic(args);
    // Keep a hint of why (without leaking secrets) on a non-contract field.
    out.error = String(e?.message || e).slice(0, 200);
    return out;
  }
}
