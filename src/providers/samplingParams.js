/**
 * Optional sampling arguments shared by agents and the session orchestrator.
 * A missing value is omitted from the provider request so the model keeps its own default.
 */

const SAMPLING_KEYS = ['temperature', 'top_p', 'top_k', 'min_p'];

const LIMITS = {
  temperature: { min: 0, max: 2, integer: false, label: 'Temperature must be a number between 0 and 2' },
  top_p: { min: 0, max: 1, integer: false, label: 'Top P must be a number between 0 and 1' },
  top_k: { min: 0, max: 100000, integer: true, label: 'Top K must be an integer between 0 and 100000' },
  min_p: { min: 0, max: 1, integer: false, label: 'Min P must be a number between 0 and 1' },
};

/**
 * Destination property names for each API.
 * A key is listed only when that provider accepts the argument.
 * Gemini uses camelCase generationConfig names.
 */
const SAMPLING_FIELDS = {
  openai: { temperature: 'temperature', top_p: 'top_p' },
  local: { temperature: 'temperature', top_p: 'top_p', top_k: 'top_k', min_p: 'min_p' },
  claude: { temperature: 'temperature', top_p: 'top_p', top_k: 'top_k' },
  gemini: { temperature: 'temperature', top_p: 'topP', top_k: 'topK' },
  qwen: { temperature: 'temperature', top_p: 'top_p', top_k: 'top_k' },
  openrouter: { temperature: 'temperature', top_p: 'top_p', top_k: 'top_k', min_p: 'min_p' },
};

/**
 * @param {*} value
 * @returns {number|undefined}
 */
function samplingNumber(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Drop blank sampling fields and coerce numbers in place.
 * null and '' clear a field (an edit merges onto the stored config, so absence would keep the old value).
 * Keys that are not present are left untouched.
 * @param {object} config
 * @returns {string[]} validation errors
 */
function normalizeSamplingParams(config) {
  const errors = [];
  if (!config || typeof config !== 'object') return errors;

  for (const key of SAMPLING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(config, key)) continue;
    const raw = config[key];
    if (raw === null || raw === undefined || raw === '') {
      delete config[key];
      continue;
    }
    const limit = LIMITS[key];
    const n = typeof raw === 'number' ? raw : Number(raw);
    const inRange = Number.isFinite(n) && n >= limit.min && n <= limit.max
      && (!limit.integer || Number.isInteger(n));
    if (!inRange) {
      errors.push(limit.label);
      continue;
    }
    config[key] = n;
  }

  return errors;
}

/**
 * Sampling values that are actually set.
 * @param {object} config
 * @returns {object}
 */
function pickSamplingParams(config) {
  const out = {};
  if (!config || typeof config !== 'object') return out;
  for (const key of SAMPLING_KEYS) {
    const n = samplingNumber(config[key]);
    if (n !== undefined) out[key] = n;
  }
  return out;
}

/**
 * Copy set sampling values from a saved config onto a provider constructor config.
 * Strings (still-encrypted blobs) and missing configs are ignored.
 * @param {object} target
 * @param {object} source
 * @returns {object}
 */
function copySamplingParams(target, source) {
  if (!target || typeof target !== 'object') return target;
  if (!source || typeof source !== 'object') return target;
  Object.assign(target, pickSamplingParams(source));
  return target;
}

module.exports = {
  SAMPLING_KEYS,
  SAMPLING_FIELDS,
  LIMITS,
  samplingNumber,
  normalizeSamplingParams,
  pickSamplingParams,
  copySamplingParams,
};
