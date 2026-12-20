// server/agents/tester-agent.js — AI review gate. Strict but pragmatic; never throws.
import { llmAvailable, llmComplete, extractJson } from './llm.js';

const DIFF_LIMIT = 12000;
const TAIL_LIMIT = 1500;

function tail(s, n = TAIL_LIMIT) {
  const t = String(s || '').trim();
  if (!t) return '(none)';
  return t.length > n ? `…${t.slice(-n)}` : t;
}
function cut(s, n = DIFF_LIMIT) {
  const t = String(s || '');
  if (!t) return '(empty diff)';
  return t.length > n ? `${t.slice(0, n)}\n… [diff truncated]` : t;
}

function heuristic(summaryNote = 'auto-approved (AI reviewer unavailable)') {
  return {
    decision: 'approve',
    confidence: 0.5,
    summary: summaryNote,
    issues: [],
    suggestions: [],
    source: 'heuristic',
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

function buildUserPrompt({ task, diff, changedFiles, buildOut, testOut, attempt }) {
  const acceptance = Array.isArray(task?.acceptance) ? task.acceptance : [];
  const allowed = Array.isArray(task?.allowedFiles) ? task.allowedFiles : [];
  const files = Array.isArray(changedFiles)
    ? changedFiles.map((f) => (typeof f === 'string' ? f : f?.path)).filter(Boolean)
    : [];
  return [
    `TASK #${task?.id ?? '?'}: ${task?.title || '(untitled)'}`,
    `Difficulty: ${task?.difficulty || 'n/a'} | Points: ${task?.points ?? 'n/a'} | Attempt: ${attempt ?? 1}`,
    '',
    'DESCRIPTION:',
    String(task?.description || '(none)'),
    '',
    'ACCEPTANCE CRITERIA:',
    acceptance.length ? acceptance.map((c, i) => `${i + 1}. ${c}`).join('\n') : '(none listed)',
    '',
    'ALLOWED FILES (globs):',
    allowed.length ? allowed.join(', ') : '(any)',
    '',
    'CHANGED FILES:',
    files.length ? files.join('\n') : '(none)',
    '',
    'DIFF:',
    cut(diff),
    '',
    'BUILD OUTPUT (tail):',
    tail(buildOut),
    '',
    'TEST OUTPUT (tail):',
    tail(testOut),
    '',
    'Decide: approve or reject (JSON only).',
  ].join('\n');
}

function normalize(parsed) {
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

  return { decision, confidence, summary, issues, suggestions, source: 'llm' };
}

/**
 * reviewSubmission({task, diff, changedFiles, buildOut, testOut, attempt})
 * -> { decision, confidence, summary, issues, suggestions, source }
 * Never throws: falls back to a heuristic approve when the LLM is unavailable/fails.
 */
export async function reviewSubmission(args = {}) {
  try {
    const available = await llmAvailable();
    if (!available) return heuristic();

    const user = buildUserPrompt(args);
    const raw = await llmComplete({
      tier: 'main',
      system: SYSTEM_PROMPT,
      user,
      timeoutMs: 60000,
      maxTokens: 900,
    });
    const parsed = extractJson(raw);
    return normalize(parsed);
  } catch (e) {
    const out = heuristic();
    // Keep a hint of why (without leaking secrets) on a non-contract field.
    out.error = String(e?.message || e).slice(0, 200);
    return out;
  }
}
