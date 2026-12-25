// Every board-editable setting: its type, default, limits and help text.
// The dashboard's Settings page, the API's validation and `npm run seed` are all driven by this list,
// so adding a setting here is enough to make it configurable.

export const EVENTS = [
  ['approval', 'An agent asks for approval'], ['blocked', 'An issue is blocked'], ['paused', 'The team pauses itself (usage limit, login, budget)'],
  ['failed', 'A run fails or times out'], ['done', 'An issue is finished'],
];
export const DAYS = [['1', 'Mon'], ['2', 'Tue'], ['3', 'Wed'], ['4', 'Thu'], ['5', 'Fri'], ['6', 'Sat'], ['0', 'Sun']];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const MERGE_METHODS = ['squash', 'merge', 'rebase'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const GROUPS = [
  { id: 'general', title: 'General' },
  { id: 'schedule', title: 'Scheduling' },
  { id: 'limits', title: 'Spending limits', help: 'Amounts are API-equivalent dollars as reported by Claude Code. On a subscription they measure usage, not money charged. Runs already in progress finish.' },
  { id: 'claude', title: 'Claude' },
  { id: 'rules', title: 'Team rules' },
  { id: 'merging', title: 'Merging' },
  { id: 'notify', title: 'Notifications' },
  { id: 'housekeeping', title: 'Housekeeping' },
];

export const SCHEMA = [
  { key: 'org_name', group: 'general', type: 'text', default: 'the company', required: true, label: 'Organization name', help: 'Used in the agents\' instructions.' },
  { key: 'issue_prefix', group: 'general', type: 'text', default: 'FM', pattern: /^[A-Z]{2,6}$/, patternHelp: '2 to 6 capital letters', label: 'Issue prefix', help: 'For new issues, like FM-12. Existing keys don\'t change.' },
  { key: 'timezone', group: 'general', type: 'timezone', default: '', label: 'Time zone', help: 'For working hours, daily limits and recurring issues, e.g. Europe/Berlin. Empty uses the server\'s.' },
  { key: 'public_url', group: 'general', type: 'url', default: '', label: 'Dashboard address', help: 'Used for links in notifications, e.g. https://foreman.example.com.' },

  { key: 'max_concurrent', group: 'schedule', type: 'int', default: '2', min: 1, max: 20, label: 'Parallel runs', help: 'How many agents may work at the same time.' },
  { key: 'run_timeout_min', group: 'schedule', type: 'int', default: '45', min: 1, max: 720, unit: 'minutes', label: 'Run time limit', help: 'A run is stopped after this. Agents can have their own limit.' },
  { key: 'followup_min', group: 'schedule', type: 'int', default: '3', min: 1, max: 1440, unit: 'minutes', label: 'Pause between queued issues', help: 'Wait after an agent\'s last run before it starts its next to-do issue.' },
  { key: 'max_failures', group: 'schedule', type: 'int', default: '3', min: 1, max: 20, label: 'Failures before blocking', help: 'An issue is blocked after this many failed runs in a row.' },
  { key: 'work_start', group: 'schedule', type: 'time', default: '', label: 'Working hours: from', help: 'New runs only start inside working hours. Leave both empty for around the clock.' },
  { key: 'work_end', group: 'schedule', type: 'time', default: '', label: 'Working hours: until', help: 'May be earlier than the start, for overnight hours.' },
  { key: 'work_days', group: 'schedule', type: 'multi', default: '1,2,3,4,5,6,0', options: DAYS, required: true, label: 'Working days' },

  { key: 'daily_budget', group: 'limits', type: 'money', default: '0', label: 'Team, per day', help: 'No new runs for the rest of the day once reached. 0 means no limit.' },
  { key: 'weekly_budget', group: 'limits', type: 'money', default: '0', label: 'Team, per week', help: 'Counted from Monday. 0 means no limit.' },
  { key: 'max_run_usd', group: 'limits', type: 'money', default: '0', label: 'Single run', help: 'Claude stops a run that goes over this, which counts as a failed run. 0 means no limit.' },

  { key: 'claude_token_file', group: 'claude', type: 'text', default: '', label: 'Token file', help: 'File on the server holding a token from claude setup-token. Empty uses the CLI\'s own login.' },
  { key: 'default_model', group: 'claude', type: 'model', default: 'sonnet', required: true, label: 'Model for new agents', help: 'An alias (opus, sonnet, haiku) or a full model name.' },
  { key: 'fallback_model', group: 'claude', type: 'model', default: '', label: 'Fallback model', help: 'Used when an agent\'s model is overloaded. Empty means none.' },
  { key: 'default_effort', group: 'claude', type: 'select', default: '', options: [['', 'Claude\'s default'], ...EFFORTS.map(e => [e, e])], label: 'Effort', help: 'How hard agents think. Agents can have their own setting.' },
  { key: 'session_max_ktokens', group: 'claude', type: 'int', default: '150', min: 0, max: 1000, unit: 'thousand tokens', label: 'Start a fresh session after', help: 'An agent continues its earlier session on an issue until the session is this large. Bigger sessions make every run cost more. 0 means never start fresh.' },

  { key: 'extra_rules', group: 'rules', type: 'textarea', default: '', max: 20000, label: 'Rules for every agent', help: 'Added to every agent\'s instructions. For one project or agent, edit that project or agent instead.' },
  { key: 'prompt_comments', group: 'rules', type: 'int', default: '15', min: 1, max: 100, label: 'Comments given to agents', help: 'How many of an issue\'s latest comments a run starts with.' },

  { key: 'merge_method', group: 'merging', type: 'select', default: 'squash', options: MERGE_METHODS.map(m => [m, m]), label: 'Merge method', help: 'How Foreman merges approved pull requests. Projects can have their own.' },
  { key: 'merge_requires_checks', group: 'merging', type: 'bool', default: '0', label: 'Require passing checks', help: 'Refuse to approve a merge while CI checks are failing or still running.' },
  { key: 'delete_merged_branch', group: 'merging', type: 'bool', default: '0', label: 'Delete the branch after merging', help: 'Deletes the pull request\'s branch on GitHub.' },

  { key: 'notify_events', group: 'notify', type: 'multi', default: 'approval,blocked,paused', options: EVENTS, label: 'Notify me when' },
  { key: 'notify_url', group: 'notify', type: 'url', default: '', secret: true, label: 'Send to (webhook address)', help: 'An ntfy topic, or a Slack or Discord webhook. Issue titles and summaries are sent there. Empty sends nothing.' },
  { key: 'notify_format', group: 'notify', type: 'select', default: 'ntfy', options: [['ntfy', 'ntfy'], ['slack', 'Slack'], ['discord', 'Discord'], ['json', 'JSON (your own service)']], label: 'Webhook type' },

  { key: 'keep_logs_days', group: 'housekeeping', type: 'int', default: '0', min: 0, max: 3650, unit: 'days', label: 'Keep run logs for', help: 'Older run logs are deleted; issues, comments, costs and run summaries stay. 0 keeps everything.' },
];

// Runtime state kept in the same table, not configuration.
export const STATE_DEFAULTS = {
  team_running: '0',   // master switch: the scheduler starts runs only when '1'
  paused_until: '',    // ISO time; set automatically on Claude usage limits
  pause_reason: '',
};

const BY_KEY = new Map(SCHEMA.map(s => [s.key, s]));
export const DEFAULTS = { ...STATE_DEFAULTS, ...Object.fromEntries(SCHEMA.map(s => [s.key, s.default])) };

export function validTimezone(tz) { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }

// Returns the value as stored (a string), or throws an Error that says what's wrong. null resets to the default.
export function normalizeSetting(key, value) {
  const s = BY_KEY.get(key);
  if (!s) throw new Error(`unknown setting ${key}`);
  if (value === null || value === undefined) return s.default;
  const bad = (why) => { throw new Error(`${s.label}: ${why}`); };
  if (s.type === 'bool') return [true, 1, '1', 'true'].includes(value) ? '1' : [false, 0, '0', 'false', ''].includes(value) ? '0' : bad('must be on or off');
  let v = Array.isArray(value) ? value.join(',') : String(value);
  if (s.type !== 'textarea') v = v.trim();
  if (s.required && !v) bad('is required');
  if (s.type === 'int' || s.type === 'money') {
    if (!v) return s.default;
    const n = Number(v);
    if (!Number.isFinite(n) || (s.type === 'int' && !Number.isInteger(n))) bad(s.type === 'int' ? 'must be a whole number' : 'must be an amount');
    const min = s.min ?? 0, max = s.max ?? 1e6;
    if (n < min || n > max) bad(`must be between ${min} and ${max}`);
    return String(n);
  }
  if (s.type === 'select' && !s.options.some(([o]) => o === v)) bad(`must be one of ${s.options.map(([o]) => o || '(empty)').join(', ')}`);
  if (s.type === 'multi') {
    const picked = v.split(',').map(x => x.trim()).filter(Boolean);
    const unknown = picked.find(x => !s.options.some(([o]) => o === x));
    if (unknown) bad(`unknown value ${unknown}`);
    return s.options.map(([o]) => o).filter(o => picked.includes(o)).join(',');
  }
  if (s.type === 'time' && v && !HHMM.test(v)) bad('must be a time like 09:00');
  if (s.type === 'timezone' && v && !validTimezone(v)) bad('unknown time zone; use a name like Europe/Berlin');
  if (s.type === 'model' && v && !/^[\w.:@/[\],-]+$/.test(v)) bad('is not a model name');
  if (s.type === 'url' && v) {
    let u; try { u = new URL(v); } catch { bad('must be a full address starting with https://'); }
    if (!['http:', 'https:'].includes(u.protocol)) bad('must start with http:// or https://');
  }
  if (s.pattern && !s.pattern.test(v)) bad(`must be ${s.patternHelp}`);
  if (s.type === 'textarea' && s.max && v.length > s.max) bad(`is too long (max ${s.max} characters)`);
  return v;
}
