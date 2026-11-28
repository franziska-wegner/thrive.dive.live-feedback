import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const API = 'https://api.github.com';
const LABELS = ['external-feedback', 'needs-triage'];
const END = '<!-- feedback-import:body:end -->';
const MAX_BODY_BYTES = 65536;

export class ImportError extends Error {
  constructor(operation, status) {
    super(`Feedback import failed: ${operation}${status ? ` (HTTP ${status})` : ''}.`);
    this.name = 'ImportError';
  }
}

function check(condition, operation) {
  if (!condition) throw new ImportError(operation);
}

export function configuration(env) {
  const source = env.GITHUB_REPOSITORY;
  check(typeof source === 'string' &&
    /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]+$/i.test(source), 'source configuration');
  const [owner, name] = source.split('/');
  const target = env.FEEDBACK_PRIVATE_REPO;
  check(typeof target === 'string' && /^[a-z\d_.-]+$/i.test(target) &&
    target !== '.' && target !== '..' && target.toLowerCase() !== name.toLowerCase(),
  'target configuration');
  check(/^\d+$/.test(env.FEEDBACK_APP_ID ?? '') &&
    typeof env.FEEDBACK_APP_PRIVATE_KEY === 'string' && env.FEEDBACK_APP_PRIVATE_KEY.trim() &&
    typeof env.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN.trim(), 'credentials configuration');
  return {
    source, target: `${owner}/${target}`, targetName: target,
    appId: env.FEEDBACK_APP_ID, privateKey: env.FEEDBACK_APP_PRIVATE_KEY,
    sourceToken: env.GITHUB_TOKEN,
  };
}

export function api(token, fetchImpl = fetch) {
  return {
    async request(method, path, data, operation) {
      let response;
      try {
        response = await fetchImpl(`${API}${path}`, {
          method,
          redirect: 'error',
          signal: AbortSignal.timeout(30000),
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
          },
          ...(data === undefined ? {} : { body: JSON.stringify(data) }),
        });
      } catch {
        throw new ImportError(operation);
      }
      if (!response.ok) throw new ImportError(operation, response.status);
      if (response.status === 204) return null;
      try {
        return await response.json();
      } catch {
        throw new ImportError(operation);
      }
    },
  };
}

async function list(client, path, operation) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = await client.request('GET',
      `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, undefined, operation);
    check(Array.isArray(batch), operation);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

function jwt(config, now) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iat: now - 60, exp: now + 540, iss: config.appId,
  })}`;
  try {
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    return `${unsigned}.${signer.sign(config.privateKey, 'base64url')}`;
  } catch {
    throw new ImportError('App authentication');
  }
}

export async function installationClient(config, fetchImpl = fetch, now = Math.floor(Date.now() / 1000)) {
  const app = api(jwt(config, now), fetchImpl);
  const installation = await app.request('GET', `/repos/${config.target}/installation`,
    undefined, 'App installation lookup');
  check(Number.isSafeInteger(installation?.id) && installation.id > 0, 'App installation lookup');
  const result = await app.request('POST', `/app/installations/${installation.id}/access_tokens`, {
    repositories: [config.targetName], permissions: { issues: 'write' },
  }, 'installation token creation');
  check(typeof result?.token === 'string' && result.token.length > 0, 'installation token creation');
  return api(result.token, fetchImpl);
}

function quote(value) {
  return String(value ?? '').split(/\r\n|\r|\n/).map(line => `> ${line}`).join('\n');
}

function excerptSection(prefix, value, sourceUrl, maxBytes) {
  const quoted = quote(value);
  const ending = `\n${END}`;
  if (Buffer.byteLength(prefix + quoted + ending, 'utf8') <= maxBytes) {
    return prefix + quoted + ending;
  }
  const notice = `\n\n[Excerpt truncated to fit the import limit. Read the complete public source.](${sourceUrl})${ending}`;
  const budget = maxBytes - Buffer.byteLength(prefix + notice, 'utf8');
  check(budget >= 0, 'space for imported excerpt');
  const excerpt = [];
  let bytes = 0;
  // Iterating code points avoids splitting UTF-8 sequences or surrogate pairs.
  for (const character of quoted) {
    bytes += Buffer.byteLength(character, 'utf8');
    if (bytes > budget) break;
    excerpt.push(character);
  }
  return prefix + excerpt.join('') + notice;
}

function issueMarker(source, number) {
  return `<!-- feedback-import:v1:${source}#${number} -->`;
}

function ownedSection(source, issue, maxBytes = MAX_BODY_BYTES) {
  const sourceUrl = `https://github.com/${source}/issues/${issue.number}`;
  const prefix = [
    issueMarker(source, issue.number), '## Public feedback', '',
    `Source: ${sourceUrl}`, '',
    '### Reporter', quote(issue.user?.login ?? 'Unknown'), '',
    '### Title', quote(issue.title), '',
    '### Report', '',
  ].join('\n');
  return excerptSection(prefix, issue.body, sourceUrl, maxBytes);
}

function replaceSection(body, marker, render) {
  const lines = String(body ?? '').split('\n');
  const starts = lines.flatMap((line, index) => line.replace(/\r$/, '') === marker ? [index] : []);
  const ends = lines.flatMap((line, index) => line.replace(/\r$/, '') === END ? [index] : []);
  check(starts.length === 1 && ends.length === 1 && ends[0] > starts[0], 'mapping integrity');
  const before = starts[0] ? `${lines.slice(0, starts[0]).join('\n')}\n` : '';
  const after = ends[0] < lines.length - 1 ? `\n${lines.slice(ends[0] + 1).join('\n')}` : '';
  return before + render(MAX_BODY_BYTES - Buffer.byteLength(before + after, 'utf8')) + after;
}

function commentMarker(source, number, id) {
  return `<!-- feedback-comment:v1:${source}#${number}:${id} -->`;
}

function commentBody(source, number, comment, maxBytes = MAX_BODY_BYTES) {
  const sourceUrl = `https://github.com/${source}/issues/${number}#issuecomment-${comment.id}`;
  const prefix = [
    commentMarker(source, number, comment.id),
    `Public comment: ${sourceUrl}`, '',
    quote(`Author: ${comment.user?.login ?? 'Unknown'}`), '',
  ].join('\n');
  return excerptSection(prefix, comment.body, sourceUrl, maxBytes);
}

function indexMarkers(items, prefix) {
  const index = new Map();
  for (const item of items) {
    if (item.pull_request) continue;
    let found = false;
    for (const rawLine of String(item.body ?? '').split('\n')) {
      const line = rawLine.replace(/\r$/, '');
      if (!line.startsWith(prefix)) continue;
      const suffix = line.slice(prefix.length);
      check(/^[1-9]\d* -->$/.test(suffix), 'mapping integrity');
      const id = Number(suffix.slice(0, -4));
      check(Number.isSafeInteger(id) && !index.has(id) && !found, 'mapping integrity');
      index.set(id, item);
      found = true;
    }
  }
  return index;
}

export async function reconcile(config, sourceClient, targetClient) {
  const sourceRoot = `/repos/${config.source}`;
  const targetRoot = `/repos/${config.target}`;
  const target = await targetClient.request('GET', targetRoot, undefined, 'target privacy check');
  check(target?.private === true &&
    target.full_name?.toLowerCase() === config.target.toLowerCase(), 'target privacy check');
  const labels = await list(targetClient, `${targetRoot}/labels`, 'triage label listing');
  check(LABELS.every(name => labels.some(label => label.name?.toLowerCase() === name)),
    'required triage labels');
  const publicIssues = await list(sourceClient,
    `${sourceRoot}/issues?state=all&sort=created&direction=asc`, 'public issue listing');
  const privateIssues = await list(targetClient,
    `${targetRoot}/issues?state=all&sort=created&direction=asc`, 'imported issue listing');
  const imports = indexMarkers(privateIssues, `<!-- feedback-import:v1:${config.source}#`);

  for (const report of publicIssues) {
    if (report.pull_request) continue;
    check(Number.isSafeInteger(report.number) && report.number > 0, 'public issue shape');
    let imported = imports.get(report.number);
    if (!imported) {
      imported = await targetClient.request('POST', `${targetRoot}/issues`, {
        title: `[External feedback #${report.number}] ${report.title ?? ''}`.slice(0, 256),
        body: ownedSection(config.source, report), labels: LABELS,
      }, 'issue creation');
      check(Number.isSafeInteger(imported?.number) && imported.number > 0, 'issue creation');
      imports.set(report.number, imported);
    } else {
      // GitHub body updates are not atomic merges; minimize the maintainer-edit window.
      imported = await targetClient.request('GET', `${targetRoot}/issues/${imported.number}`,
        undefined, 'imported issue read');
      const updated = replaceSection(imported.body, issueMarker(config.source, report.number),
        maxBytes => ownedSection(config.source, report, maxBytes));
      if (updated !== imported.body) {
        await targetClient.request('PATCH', `${targetRoot}/issues/${imported.number}`,
          { body: updated }, 'issue update');
      }
    }
    const publicComments = await list(sourceClient, `${sourceRoot}/issues/${report.number}/comments`,
      'public comment listing');
    const privateComments = await list(targetClient, `${targetRoot}/issues/${imported.number}/comments`,
      'imported comment listing');
    const comments = indexMarkers(privateComments,
      `<!-- feedback-comment:v1:${config.source}#${report.number}:`);
    for (const comment of publicComments) {
      check(Number.isSafeInteger(comment.id) && comment.id > 0, 'public comment shape');
      const previous = comments.get(comment.id);
      if (!previous) {
        const created = await targetClient.request('POST',
          `${targetRoot}/issues/${imported.number}/comments`,
          { body: commentBody(config.source, report.number, comment) }, 'comment creation');
        comments.set(comment.id, created);
      } else {
        const current = await targetClient.request('GET', `${targetRoot}/issues/comments/${previous.id}`,
          undefined, 'imported comment read');
        const updated = replaceSection(current.body,
          commentMarker(config.source, report.number, comment.id),
          maxBytes => commentBody(config.source, report.number, comment, maxBytes));
        if (updated !== current.body) {
          await targetClient.request('PATCH', `${targetRoot}/issues/comments/${previous.id}`,
            { body: updated }, 'comment update');
        }
      }
    }
  }
}

export async function run(env = process.env, fetchImpl = fetch) {
  check(['issues', 'issue_comment', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME),
    'workflow event');
  let event;
  try {
    event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  } catch {
    throw new ImportError('workflow event');
  }
  check(typeof event.repository?.default_branch === 'string' &&
    env.GITHUB_REF === `refs/heads/${event.repository.default_branch}` &&
    event.repository?.full_name === env.GITHUB_REPOSITORY, 'trusted default branch');
  if (env.GITHUB_EVENT_NAME === 'issue_comment' && event.issue?.pull_request) return;
  const config = configuration(env);
  const target = await installationClient(config, fetchImpl);
  let failure;
  try {
    await reconcile(config, api(config.sourceToken, fetchImpl), target);
  } catch (error) {
    failure = error;
  } finally {
    try {
      await target.request('DELETE', '/installation/token', undefined, 'installation token revocation');
    } catch (error) {
      failure = failure ? new ImportError('reconciliation and installation token revocation') : error;
    }
  }
  if (failure) throw failure;
}

export async function main(env = process.env, fetchImpl = fetch, output = console) {
  try {
    await run(env, fetchImpl);
    output.log('Public feedback reconciliation completed.');
    return 0;
  } catch (error) {
    output.error(error instanceof ImportError ? error.message : 'Feedback import failed: unexpected error.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
