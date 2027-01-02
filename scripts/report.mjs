// Turns what Sentry recorded into a report for the agent.
//
// Whoever can cause an error in the application can write parts of it, and with the address that every browser app
// carries (the DSN), anybody can send a complete event that never happened. So nothing gets through as it came:
// invisible characters are dropped, long texts cut, personal data masked, and variables only described.
// Everything that is not listed here stays in Sentry: users, cookies, headers, request bodies, query strings.

const LIMITS = { message: 600, code: 200, name: 200, breadcrumb: 200, breadcrumbs: 12, frames: 20, variables: 12 };

const TAGS = ['environment', 'release', 'runtime', 'browser', 'os', 'device', 'transaction', 'handled', 'mechanism'];

// ---------------------------------------------------------------- text

/** Characters that a person does not see but a model reads: controls, zero width, direction marks, Unicode "tags". */
const INVISIBLE =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const MASKS = [
  // What follows ? and # in an address, and the password in front of a host
  [/([?#])[\w.~%[\]-]{1,60}=[^\s'"`<>]*/g, '$1<query>'],
  [/(\b[a-z][a-z0-9+.-]{1,30}:\/\/)[^\s/@]{1,200}@/gi, '$1<credential>@'],
  [/\b(?:Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, '<credential>'],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, '<token>'],
  [/\b(?:(?:sk|pk|rk|gh[opsur]|github_pat|glpat|xox[abps])[-_][\w-]{12,}|sntr[a-z]{1,2}_[\w+/=-]{12,}|(?:AKIA|ASIA)[A-Z\d]{16}|AIza[\w-]{35}|npm_\w{36}|SG\.[\w-]{16,}\.[\w-]{16,})/g, '<key>'],
  // "password=abc123", "API key 9f8e7d6c": only with a digit in it, or "unexpected token" would lose its meaning
  [/\b((?:api|access|secret|private|auth)[ _-]?key|token|secret|password|passwd|pwd)(["']?(?:\s*[:=]\s*|\s+)["']?)(?=[^\s"',;&]{0,80}\d)[^\s"',;&]{6,}/gi, '$1$2<credential>'],
  [/\b[\da-f]{32,}\b/gi, (hex) => `<${hex.length} hex characters>`],
  [/[\w.+-]{1,64}(?:@|%40)(?:[\w-]{1,63}\.){1,5}[a-z]{2,24}\b/gi, '<email>'],
  [/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g, '<ip address>'],
  // IPv6, either all eight parts or with "::". The digit keeps names such as Abc::Def out
  [/(?<![\w:])(?=[\da-f:]*\d)(?:(?:[\da-f]{1,4}:){7}[\da-f]{1,4}|(?:[\da-f]{1,4}(?::[\da-f]{1,4}){0,6})?::(?:[\da-f]{1,4}(?::[\da-f]{1,4}){0,6})?)(?![\w:])/gi, '<ip address>'],
  [/(?<![\w.])\+?\d(?:[ -]?\d){8,}(?![\w.])/g, (digits) => `<${digits.replace(/\D/g, '').length} digits>`],
];

/** Text without hidden characters, `max` of them at most. For names, paths and code. */
export function clean(value, max = LIMITS.name) {
  const text = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  const visible = text.slice(0, max * 8).replace(ANSI, '').replace(INVISIBLE, '').trim();
  return visible.length > max ? `${visible.slice(0, max)} … (cut)` : visible;
}

/** The same, and without personal data. For whatever may contain something that a user typed or sent. */
export function masked(value, max) {
  let text = clean(value, max * 4);
  for (const [pattern, mask] of MASKS) text = text.replace(pattern, mask);
  return clean(text, max);
}

/** Small numbers are amounts and positions. Longer or very exact ones may be a code, a card, a phone or a place. */
const SMALL_NUMBER = /^-?\d{1,3}(?:\.\d{1,2})?$/;

/**
 * What kind of value a variable had, without the value: enough to see that something was missing or empty, too little
 * to give away a customer or to carry instructions. Small numbers, booleans and empty values stay as they are.
 */
export function shape(value, depth = 0) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return SMALL_NUMBER.test(value) ? value : `number with ${String(value).replace(/\D/g, '').length} digits`;
  if (Array.isArray(value)) return value.length ? `list with ${value.length}` : [];
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (!keys.length || depth) return keys.length ? `object with ${keys.length} keys` : {};
    return Object.fromEntries(keys.slice(0, LIMITS.variables).map((key) => [clean(key, 40), shape(value[key], depth + 1)]));
  }
  // Python sends every variable as the text that repr() gives
  const text = String(value).trim();
  if (/^(?:None|True|False|null|undefined|NaN|\[\]|\{\}|\(\)|''|""|set\(\))$/.test(text) || SMALL_NUMBER.test(text)) return text;
  const object = text.match(/^<([A-Za-z_][\w.]{0,60})[ >]/) ?? text.match(/^([A-Za-z_][\w.]{0,60})\(/);
  if (object) return `<${object[1]}>`;
  return /^['"b]/.test(text) ? `text with ${Math.max(text.length - 2, 0)} characters` : `value with ${text.length} characters`;
}

// ---------------------------------------------------------------- files

const segments = (path) =>
  path
    .replace(/[?#].*$/, '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\/\/?/i, '') // webpack:///, app:///, file://, https://
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..' && part !== '~');

/** A full path on a computer: /app/cart.py, C:\app\cart.js, file:///app/cart.js. Not webpack:/// or the address of a page. */
const FULL_PATH = /^(?:\/(?!\/)|file:\/\/\/|[a-z]:[\\/])/i;

/**
 * Knows the files of the repository and finds the one that a stack trace means, however the path was written. Gives back
 * a list, because in a repository with several services two files can fit.
 *
 * `onServer`: the full paths in the same report. A framework can have a db/table.php like the repository, and one path
 * alone does not tell them apart, because on the server the folders above may have any name. But if another path ends
 * with a complete path of the repository, what stands before it is the folder where the repository is on the server.
 */
export function fileFinder(paths, onServer = []) {
  const byName = new Map();
  for (const path of paths) {
    const parts = path.split('/');
    const name = parts.at(-1);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push({ path, parts });
  }

  /** The files that share the longest end with a path, out of those where `enough` accepts its length. */
  function closest(wanted, enough) {
    let best = [];
    let length = 0;
    for (const file of byName.get(wanted.at(-1)) ?? []) {
      let same = 0;
      while (same < wanted.length && same < file.parts.length && wanted.at(-1 - same) === file.parts.at(-1 - same)) same += 1;
      if (!enough(same, file)) continue;
      if (same > length) [best, length] = [[file], same];
      else if (same === length) best.push(file);
    }
    return { best, length };
  }

  const complete = (same, file) => same === file.parts.length;
  // Either path has to end with the whole other one, or they share at least a folder and the name
  const similar = (wanted) => (same, file) => same >= 2 || same === wanted.length || complete(same, file);

  const roots = onServer.filter((path) => typeof path === 'string' && FULL_PATH.test(path)).map(segments).flatMap((wanted) => {
    const { best, length } = closest(wanted, similar(wanted));
    // A name alone, such as index.php, is in many folders and says nothing
    return best.length === 1 && length >= 2 && complete(length, best[0]) ? [wanted.slice(0, -length)] : [];
  });

  /**
   * Once a folder of the repository is known, everything that follows it has to fit. It may still be the end of a longer
   * path, because a part of the repository can lie higher on the server: backend/cart.py as /app/cart.py.
   */
  const inRoot = (wanted) => {
    const inside = roots.filter((root) => root.every((part, index) => part === wanted[index]));
    return (same, file) => complete(same, file) || inside.some((root) => same >= wanted.length - root.length);
  };

  return function find(fullPath, ...others) {
    let several = [];
    for (const candidate of [fullPath, ...others]) {
      if (typeof candidate !== 'string' || !candidate) continue;
      const wanted = segments(candidate);
      const strict = roots.length > 0 && candidate === fullPath && FULL_PATH.test(fullPath);
      const files = closest(wanted, strict ? inRoot(wanted) : similar(wanted)).best.map(({ path }) => path);
      // If the full path is of another program, the shorter ways to write it only look more like ours
      if (files.length === 1 || (strict && !files.length)) return files;
      if (!several.length) several = files;
    }
    return several;
  };
}

/** Java and Kotlin only name the file, the folders are in the module: com.acme.Cart and Cart.java */
function fromModule({ module, filename }) {
  if (!module || !/\.(java|kt|scala|groovy)$/.test(filename ?? '')) return undefined;
  return `${module.split('.').slice(0, -1).join('/')}/${filename}`;
}

// ---------------------------------------------------------------- the report

const LIBRARY = /(?:^|\/)(?:node_modules|site-packages|dist-packages|vendor|gems|\.cargo|pkg\/mod|\.m2)\//;

function toFrame(frame, own, find) {
  const files = own ? find(frame.absPath, fromModule(frame), frame.filename) : [];
  const line = Number.isInteger(frame.lineNo) ? frame.lineNo : null;
  const code = (frame.context ?? []).find(([number]) => number === line)?.[1];
  const place = files.length === 1 ? { file: files[0] }
    : files.length ? { one_of: files.slice(0, 5) }
      // The address of a page can stand here as well
      : own ? { not_in_repository: masked(frame.filename ?? frame.module ?? frame.absPath, LIMITS.name) } : { library: clean(frame.filename ?? frame.module ?? frame.absPath) };
  const variables = files.length && frame.vars && Object.entries(frame.vars).slice(0, LIMITS.variables);
  return {
    ...place,
    line,
    function: clean(frame.function),
    ...(code && { code: clean(code, LIMITS.code) }),
    ...(variables && variables.length && { variables: Object.fromEntries(variables.map(([name, value]) => [clean(name, 40), shape(value)])) }),
  };
}

/** Our own frames, and what happened in a library after the last of them, because that is where the error was raised. */
function choose(frames) {
  const inLibrary = (frame) => LIBRARY.test(`${frame.absPath ?? ''} ${frame.filename ?? ''}`.replaceAll('\\', '/'));
  // Some SDKs mark nothing as the application's own. Then everything outside of the usual library folders counts.
  const marked = frames.some((frame) => frame.inApp);
  const isOwn = (frame) => (marked ? frame.inApp : true) && !inLibrary(frame);
  const lastOwn = frames.findLastIndex(isOwn);
  const shown = frames.filter((frame, index) => isOwn(frame) || index > lastOwn).slice(lastOwn < 0 ? -5 : -LIMITS.frames);
  return { shown: shown.map((frame) => ({ frame, own: isOwn(frame) })), left_out: frames.length - shown.length };
}

const entry = (event, type) => event.entries?.find((item) => item.type === type)?.data;

function toBreadcrumb({ category, type, level, message, data }) {
  const http = data?.status_code !== undefined || data?.method !== undefined;
  const text = http ? [data.method, pathOnly(data.url), data.status_code].filter(Boolean).join(' ') : message;
  return { kind: clean(category ?? type, 60), ...(level && level !== 'info' && { level: clean(level, 20) }), text: masked(text, LIMITS.breadcrumb) };
}

/** Without the host and without what follows the question mark, which often holds personal data. */
function pathOnly(address) {
  if (typeof address !== 'string') return '';
  return masked(address.replace(/^[a-z]+:\/\/[^/?#]*/i, '').replace(/[?#].*$/, '') || '/', LIMITS.name);
}

/** `paths`: every file of the repository. */
export function toReport(issue, event, paths) {
  const raised = (entry(event, 'exception')?.values ?? []).filter(Boolean).map((exception) => ({ exception, ...choose(exception.stacktrace?.frames ?? []) }));
  // Only from frames that are in the report: whatever makes the search stricter is then a file in the report itself, so
  // this can never be the reason why a report has no file at all
  const find = fileFinder(paths, raised.flatMap(({ shown }) => shown.filter(({ own }) => own).map(({ frame }) => frame.absPath)));
  const exceptions = raised.map(({ exception, shown, left_out }) => ({
    type: clean(exception.type, 100),
    message: masked(exception.value, LIMITS.message),
    handled: exception.mechanism?.handled ?? null,
    frames: shown.map(({ frame, own }) => toFrame(frame, own, find)),
    left_out,
  }));
  const request = entry(event, 'request');
  const breadcrumbs = (entry(event, 'breadcrumbs')?.values ?? []).filter(Boolean).slice(-LIMITS.breadcrumbs).map(toBreadcrumb);
  const tags = (event.tags ?? []).filter(({ key }) => TAGS.includes(key)).map(({ key, value }) => [key, key === 'transaction' ? masked(value, 100) : clean(value, 100)]); // versions look like addresses

  return {
    error: {
      times_seen: Number(issue.count) || null,
      users_affected: Number(issue.userCount) || 0,
      first_seen: clean(issue.firstSeen, 40),
      last_seen: clean(issue.lastSeen, 40),
      platform: clean(event.platform ?? issue.platform, 40),
    },
    tags: Object.fromEntries(tags),
    ...(request && { request: { method: clean(request.method, 10), path: pathOnly(request.url) } }),
    // Sentry lists the first cause first. In each stack trace, the last frame is where the error was raised.
    exceptions,
    ...(breadcrumbs.length && { before_the_error: breadcrumbs }),
  };
}

/** The files of the repository that the stack traces of a report point to. */
export const filesIn = (report) => [
  ...new Set(report.exceptions.flatMap(({ frames }) => frames.flatMap(({ file, one_of: files = [] }) => file ?? files))),
];

/** As JSON, because there a line break in an error message cannot become a new line in the prompt, nor an end tag its end. */
export const toText = (report) => JSON.stringify(report, null, 1).replaceAll('</', '<\\/');
