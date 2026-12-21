// VibeClass — central configuration. All paths derive from CONFIG.rootDir (never process.cwd()).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const rootDir = path.resolve(__dirname, '..');
// Data dir is overridable (tests / multiple instances): VC_DATA_DIR (or VIBECLASS_DATA_DIR).
const envDataDir = String(process.env.VC_DATA_DIR || process.env.VIBECLASS_DATA_DIR || '').trim();
const dataDir = envDataDir ? path.resolve(envDataDir) : path.join(rootDir, 'data');
const port = Number(process.env.PORT) || 4321;
const host = process.env.HOST || '0.0.0.0';

const envNum = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const CONFIG = {
  rootDir,
  dataDir,
  repoDir: path.join(dataDir, 'git', 'class.git'),
  templateDir: path.join(rootDir, 'template'),
  webDir: path.join(rootDir, 'web'),
  liveRoot: path.join(dataDir, 'live'),
  workDir: path.join(dataDir, 'work'),
  stateFile: path.join(dataDir, 'state.json'),
  queueFile: path.join(dataDir, 'queue.json'),
  port,
  host,
  trustProxy: process.env.TRUST_PROXY === '1', // honour X-Forwarded-For for rate-limit keys only when set
  publicUrl: process.env.PUBLIC_URL || `http://localhost:${port}`,
  teacherPin: process.env.TEACHER_PIN ? String(process.env.TEACHER_PIN).trim() : null, // env override; otherwise state.session.teacherPin
  sprintDurationSec: envNum('SPRINT_SEC', 600),
  maxStudents: envNum('VC_MAX_STUDENTS', 80),
  llm: {
    baseUrl: process.env.LLM_BASE_URL || '',
    apiKey: process.env.LLM_API_KEY || '',
    model: process.env.LLM_MODEL || '',
    timeoutMs: Number(process.env.LLM_TIMEOUT_MS) || 45000,
    // Optional cheap/free model tier for simple jobs (decompose, helper drafts, summaries).
    fastModel: process.env.LLM_FAST_MODEL || '',
    fastBaseUrl: process.env.LLM_FAST_BASE_URL || '',
    fastApiKey: process.env.LLM_FAST_API_KEY || '',
    disabled: process.env.LLM_DISABLED === '1',
  },
};

/**
 * Paths handed to native tools (git, etc.) should use forward slashes on Windows.
 */
export function toGitPath(p) {
  return String(p == null ? '' : p).replace(/\\/g, '/');
}
