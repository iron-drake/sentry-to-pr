// The doorbell between Sentry and GitHub, as a Cloudflare Worker.
//
// Sentry can call an address when there is a new issue, but only with its own kind of message, and GitHub only listens
// to its own. This passes on the number of the issue and nothing else, so no text from an error ever takes this way.

export default {
  async fetch(request, env, context) {
    if (request.method !== 'POST') return new Response('Only for Sentry.\n', { status: 405 });
    const body = await request.text();
    if (!(await isFromSentry(body, request.headers.get('sentry-hook-signature'), env.SENTRY_SECRET))) {
      return new Response('Wrong signature.\n', { status: 401 });
    }
    const issue = readIssue(JSON.parse(body));
    const repository = issue && new Map(Object.entries(JSON.parse(env.REPOSITORIES))).get(issue.project);
    if (!repository) return new Response('Nothing to do.\n');

    // Sentry waits for one second, and it does not repeat a message to an internal integration that failed.
    // So it gets its answer right away, and the trying again happens here.
    context.waitUntil(startWorkflow(repository, issue.id, env));
    return new Response('On its way.\n', { status: 202 });
  },
};

/** Sentry signs the exact bytes of the message with the client secret of the integration. */
export async function isFromSentry(body, signature, secret) {
  if (!secret || !/^[0-9a-f]{64}$/.test(signature ?? '')) return false;
  const encode = (text) => new TextEncoder().encode(text);
  const key = await crypto.subtle.importKey('raw', encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const bytes = Uint8Array.from(signature.match(/../g), (pair) => parseInt(pair, 16));
  return crypto.subtle.verify('HMAC', key, bytes, encode(body)); // takes the same time for every wrong signature
}

/** The number and the project of an error, from an alert ("triggered") or a new issue ("created"). Otherwise null. */
export function readIssue({ action, data }) {
  const { event, issue } = data ?? {};
  if (action === 'triggered' && event) {
    // An alert only has the number of the project. Its name is in the address: /api/0/projects/<org>/<project>/events/
    return valid(event.issue_id, event.url?.match(/\/projects\/[^/]+\/([^/]+)\/events\//)?.[1]);
  }
  // Feedback from users and failed uptime checks are issues, too
  return action === 'created' && issue?.issueCategory === 'error' ? valid(issue.id, issue.project?.slug) : null;
}

const valid = (id, project) => (/^\d{1,20}$/.test(id ?? '') && project ? { id: String(id), project } : null);

export async function startWorkflow(repository, issue, env, pauses = [1, 4, 10]) {
  for (const pause of [...pauses, null]) {
    const problem = await dispatch(repository, issue, env);
    if (!problem) return true;
    console.error(`Issue ${issue} for ${repository}: ${problem}`);
    if (pause !== null) await new Promise((resolve) => setTimeout(resolve, pause * 1000));
  }
  return false; // if the workflow also looks for errors by itself, it finds this one later
}

/** Starts the workflow on the default branch. Gives back what went wrong, or null. */
async function dispatch(target, issue, env) {
  const [owner, name, workflow = 'sentry-to-pr.yml'] = target.split('/');
  const github = async (path, options) => {
    const response = await fetch(`https://api.github.com/repos/${owner}/${name}${path}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${env.GITHUB_TOKEN}`, 'User-Agent': 'sentry-to-pr' },
      ...options,
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return response;
  };
  try {
    const { default_branch: ref } = await (await github('')).json();
    await github(`/actions/workflows/${workflow}/dispatches`, { method: 'POST', body: JSON.stringify({ ref, inputs: { issue } }) });
    return null;
  } catch (error) {
    return error.message;
  }
}
