// server/agents/llm.js — provider chain: HTTP OpenAI-compatible -> hermes CLI -> LLM_UNAVAILABLE.
import { spawn } from 'node:child_process';
import { CONFIG } from '../config.js';

const HERMES_MAX_PROMPT = 16000;
const ANSI_RE = /\x1B\[[0-9;?]*[A-Za-z]|\x1B\][^\x07]*\x07/g;

function stripAnsi(s) {
  return String(s || '').replace(ANSI_RE, '');
}

function llmCfg() {
  const c = CONFIG?.llm || {};
  return {
    baseUrl: c.baseUrl || '',
    apiKey: c.apiKey || '',
    model: c.model || '',
    timeoutMs: Number(c.timeoutMs) > 0 ? Number(c.timeoutMs) : 45000,
  };
}

/** Run `hermes -z <prompt>` (retries hermes.exe on ENOENT). Resolves { found, ok, stdout, stderr }. */
function runHermes(prompt, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let active = null;
    let timer = null;

    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const attempt = (bin, isFallback) => {
      let child;
      try {
        child = spawn(bin, ['-z', prompt], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
        });
      } catch (e) {
        finish({ found: false, ok: false, stdout: '', stderr: String(e?.message || e) });
        return;
      }
      active = child;

      child.on('error', (e) => {
        if (child !== active) return;
        if (!isFallback && e && e.code === 'ENOENT') {
          attempt('hermes.exe', true);
          return;
        }
        finish({
          found: !(e && e.code === 'ENOENT'),
          ok: false,
          stdout,
          stderr: String(e?.message || e),
        });
      });
      child.stdout?.on('data', (d) => {
        stdout += d.toString();
        if (stdout.length > 400000) stdout = stdout.slice(-200000);
      });
      child.stderr?.on('data', (d) => {
        stderr += d.toString();
        if (stderr.length > 100000) stderr = stderr.slice(-50000);
      });
      child.on('close', (code) => {
        if (child !== active) return;
        finish({ found: true, ok: code === 0, stdout, stderr });
      });
    };

    timer = setTimeout(() => {
      if (done) return;
      try { active?.kill('SIGKILL'); } catch { /* ignore */ }
      if (process.platform === 'win32' && active?.pid) {
        try { spawn('taskkill', ['/pid', String(active.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* ignore */ }
      }
      finish({ found: true, ok: false, stdout, stderr: stderr + `\n[timeout after ${timeoutMs}ms]` });
    }, timeoutMs);

    attempt('hermes', false);
  });
}

/** Quick probe: is the hermes CLI launchable? */
async function probeHermes() {
  // `--version` is cheap; even a non-zero exit means the binary exists.
  const r = await runHermesArgv(['--version'], 8000);
  return r.found;
}

export function runHermesArgv(args, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    let active = null;
    const finish = (found) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({ found });
    };
    const attempt = (bin, isFallback) => {
      let child;
      try {
        child = spawn(bin, args, { windowsHide: true, stdio: 'ignore', env: process.env });
      } catch {
        finish(false);
        return;
      }
      active = child;
      child.on('error', (e) => {
        if (child !== active) return;
        if (!isFallback && e && e.code === 'ENOENT') { attempt('hermes.exe', true); return; }
        finish(!(e && e.code === 'ENOENT'));
      });
      child.on('close', () => {
        if (child !== active) return;
        finish(true);
      });
    };
    timer = setTimeout(() => {
      if (done) return;
      // Kill the hung probe child too (item 192) — runHermes() already does this;
      // resolving without killing left an orphan `hermes --version` behind.
      try { active?.kill('SIGKILL'); } catch { /* ignore */ }
      if (process.platform === 'win32' && active?.pid) {
        try { spawn('taskkill', ['/pid', String(active.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* ignore */ }
      }
      finish(false);
    }, timeoutMs);
    attempt('hermes', false);
  });
}

let availPromise = null;

/** Cached: true if HTTP provider configured OR hermes CLI on PATH. */
export function llmAvailable() {
  if (CONFIG?.llm?.disabled) return Promise.resolve(false);
  if (!availPromise) {
    availPromise = (async () => {
      try {
        if (llmCfg().baseUrl || CONFIG?.llm?.fastBaseUrl) return true;
        return await probeHermes();
      } catch {
        return false;
      }
    })();
  }
  return availPromise;
}

async function httpComplete({ system, user, timeoutMs, maxTokens, override }) {
  const cfg = { ...llmCfg(), ...(override || {}) };
  if (!cfg.baseUrl) throw new Error('HTTP provider not configured');
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const body = {
    model: cfg.model,
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: user },
    ],
    temperature: 0.2,
    stream: false,
  };
  if (Number(maxTokens) > 0) body.max_tokens = Number(maxTokens);

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs || cfg.timeoutMs),
  });
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch { /* ignore */ }
    throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string' && content.trim()) return content;
  if (Array.isArray(content)) {
    const joined = content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
    if (joined.trim()) return joined;
  }
  throw new Error('empty LLM response');
}

/**
 * { system, user, timeoutMs?, maxTokens? } -> response text.
 * Provider chain: HTTP OpenAI-compatible -> hermes CLI -> throw Error('LLM_UNAVAILABLE').
 */
export async function llmComplete({ system = '', user = '', timeoutMs, maxTokens, tier } = {}) {
  const cfg = llmCfg();
  if (CONFIG?.llm?.disabled) throw new Error('LLM_UNAVAILABLE');
  const httpTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : cfg.timeoutMs;
  let lastErr = null;

  // Cheap/free model tier for simple jobs: tier:'fast' uses the fast model when configured,
  // falling back to the main provider chain on failure.
  if (CONFIG?.llm?.fastModel && (tier === 'fast' || !cfg.baseUrl) && (CONFIG.llm.fastBaseUrl || cfg.baseUrl)) {
    try {
      return await httpComplete({
        system,
        user,
        timeoutMs: httpTimeout,
        maxTokens,
        override: {
          baseUrl: CONFIG.llm.fastBaseUrl || cfg.baseUrl,
          apiKey: CONFIG.llm.fastApiKey || cfg.apiKey || '',
          model: CONFIG.llm.fastModel,
        },
      });
    } catch (e) {
      lastErr = e;
      if (tier === 'fast') throw Object.assign(new Error('LLM_UNAVAILABLE'), { cause: lastErr });
    }
  }

  if (cfg.baseUrl) {
    try {
      return await httpComplete({ system, user, timeoutMs: httpTimeout, maxTokens });
    } catch (e) {
      lastErr = e;
    }
  }

  try {
    let prompt = system ? `${system}\n\n${user}` : String(user || '');
    if (prompt.length > HERMES_MAX_PROMPT) {
      prompt = prompt.slice(0, HERMES_MAX_PROMPT) + '\n[truncated]';
    }
    const hermesTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 120000;
    const r = await runHermes(prompt, hermesTimeout);
    const out = stripAnsi(r.stdout).trim();
    if (r.found && r.ok && out) return out;
    if (r.found && out && !r.ok) {
      // Non-zero exit with output: treat as failure, keep as last error.
      lastErr = new Error(`hermes exited non-zero: ${stripAnsi(r.stderr).slice(0, 200)}`);
    } else if (r.found) {
      lastErr = new Error(`hermes produced no output: ${stripAnsi(r.stderr).slice(0, 200)}`);
    }
  } catch (e) {
    lastErr = e;
  }

  const err = new Error('LLM_UNAVAILABLE');
  if (lastErr) err.cause = lastErr;
  throw err;
}

function tryParse(s) {
  const text = String(s || '').trim();
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { /* repair below */ }
  // Trailing commas before } or ]
  const repaired = text.replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(repaired); } catch { /* give up */ }
  return undefined;
}

/** Extract balanced {...} or [...] starting at the first opener, string/escape aware. */
function balancedSpan(text, start) {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Tolerant JSON parser: fenced ```json blocks, direct JSON, first balanced {...}/[...],
 * trailing-comma repair. Throws on failure.
 */
export function extractJson(text) {
  if (text && typeof text === 'object') return text;
  const raw = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!raw) throw new Error('extractJson: empty text');

  // 1. Direct
  const direct = tryParse(raw);
  if (direct !== undefined) return direct;

  // 2. Fenced blocks
  const fenceRe = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let m;
  while ((m = fenceRe.exec(raw)) !== null) {
    const body = m[1].trim();
    const parsed = tryParse(body);
    if (parsed !== undefined) return parsed;
    const bs = scanBalanced(body);
    if (bs !== undefined) return bs;
  }

  // 3. First balanced object/array anywhere in the text
  const bs = scanBalanced(raw);
  if (bs !== undefined) return bs;

  throw new Error('extractJson: no valid JSON found');
}

function scanBalanced(s) {
  // Try each opener in order; earliest first.
  const order = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{' || s[i] === '[') order.push(i);
  }
  // Prefer the earliest opener; if that fails, try later ones (limited attempts).
  let attempts = 0;
  for (const idx of order) {
    if (attempts >= 12) break;
    attempts++;
    const span = balancedSpan(s, idx);
    if (!span) continue;
    const parsed = tryParse(span);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Full provider chain: fast tier -> main tier -> hermes CLI -> (caller falls back to heuristic)
// ---------------------------------------------------------------------------

/**
 * Like llmComplete, but tries the fast tier first, then the main HTTP tier, then the
 * hermes CLI. Resolves { text, provider } where provider is 'fast' | 'main' | 'hermes'.
 * Throws Error('LLM_UNAVAILABLE') when every provider fails or the LLM is disabled.
 */
export async function llmCompleteChain({ system = '', user = '', timeoutMs, maxTokens } = {}) {
  const cfg = llmCfg();
  if (CONFIG?.llm?.disabled) throw new Error('LLM_UNAVAILABLE');
  const httpTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : cfg.timeoutMs;
  const fast = CONFIG?.llm || {};
  let lastErr = null;

  // 1) fast tier
  if (fast.fastModel && (fast.fastBaseUrl || cfg.baseUrl)) {
    try {
      const text = await httpComplete({
        system,
        user,
        timeoutMs: httpTimeout,
        maxTokens,
        override: {
          baseUrl: fast.fastBaseUrl || cfg.baseUrl,
          apiKey: fast.fastApiKey || cfg.apiKey || '',
          model: fast.fastModel,
        },
      });
      return { text, provider: 'fast' };
    } catch (e) {
      lastErr = e;
    }
  }

  // 2) main tier
  if (cfg.baseUrl) {
    try {
      const text = await httpComplete({ system, user, timeoutMs: httpTimeout, maxTokens });
      return { text, provider: 'main' };
    } catch (e) {
      lastErr = e;
    }
  }

  // 3) hermes CLI
  try {
    let prompt = system ? `${system}\n\n${user}` : String(user || '');
    if (prompt.length > HERMES_MAX_PROMPT) prompt = prompt.slice(0, HERMES_MAX_PROMPT) + '\n[truncated]';
    const hermesTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 120000;
    const r = await runHermes(prompt, hermesTimeout);
    const out = stripAnsi(r.stdout).trim();
    if (r.found && r.ok && out) return { text: out, provider: 'hermes' };
    if (r.found && out && !r.ok) {
      lastErr = new Error(`hermes exited non-zero: ${stripAnsi(r.stderr).slice(0, 200)}`);
    } else if (r.found) {
      lastErr = new Error(`hermes produced no output: ${stripAnsi(r.stderr).slice(0, 200)}`);
    }
  } catch (e) {
    lastErr = e;
  }

  const err = new Error('LLM_UNAVAILABLE');
  if (lastErr) err.cause = lastErr;
  throw err;
}
