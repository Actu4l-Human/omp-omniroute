import {readFileSync} from 'node:fs';

export const UPSTREAM_REPO = 'can1357/oh-my-pi';
export const RELEASE_LABEL = 'omp-release';
export const MAX_ISSUE_BODY_LENGTH = 65536;

const GITHUB_API_ORIGIN = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TITLE_PATTERN = /^OMP v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*) released$/;
const MARKER_PATTERN = /<!--\s*omp-release:v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\s*-->/g;
// Alternatives in order: fenced code, inline code and URLs (kept as is), then a user mention.
// Package scopes such as @oh-my-pi/pi-ai and addresses such as pkg@1.2.3 are not mentions.
const CODE_URL_OR_MENTION_PATTERN =
  /^(`{3,}|~{3,})[^`\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))|(?<![`\\])(`+)(?!`)[^\n]*?(?<!`)\2(?!`)|https?:\/\/[^\s<>()[\]]+|(?<![A-Za-z0-9])\\?@([A-Za-z0-9][\w-]*)(?![\w-]|\/\w)/gm;
// GitHub adds a backlink to every issue or pull request that a github.com URL names.
const BACKLINK_URL_PATTERN = /https?:\/\/(?:www\.)?github\.com(?=\/[\w.-]+\/[\w.-]+\/(?:issues|pull|discussions)\/\d)/gi;
const UPSTREAM_RELEASE_URL_PREFIX = `https://github.com/${UPSTREAM_REPO}/releases/`;

const LABEL_CONFIG = {
  name: RELEASE_LABEL,
  color: '1d76db',
  description: 'Upstream Oh My Pi (OMP) stable release notification',
};

export interface CompatibilityManifest {
  devDependencies?: Record<string, string>;
  omp?: {
    compatibility?: {
      host?: string;
      tested?: string[];
    };
  };
}

export interface UpstreamRelease {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  created_at?: unknown;
  body?: unknown;
}

export interface ParsedRelease {
  version: string;
  tag: string;
  htmlUrl: string;
  publishedAt: string;
  body: string | null;
}

export interface WatchOptions {
  repo: string;
  manifest: CompatibilityManifest;
  fetchImpl?: typeof fetch;
  token?: string;
  dryRun?: boolean;
  log?: (message: string) => void;
}

export interface CreatedIssueSummary {
  version: string;
  tag: string;
  title: string;
  body: string;
  issueNumber?: number;
  dryRun: boolean;
}

export interface WatchResult {
  maxTested: string;
  candidates: string[];
  skipped: string[];
  created: CreatedIssueSummary[];
  dryRun: boolean;
}

export function parseSemver(version: string): [number, number, number] {
  const match = SEMVER_PATTERN.exec(version);
  if (!match) throw new Error(`Invalid semantic version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

export function issueTitle(version: string): string {
  parseSemver(version);
  return `OMP v${version} released`;
}

export function issueMarker(version: string): string {
  parseSemver(version);
  return `<!-- omp-release:v${version} -->`;
}

export function extractVersionsFromIssue(issue: {title?: unknown; body?: unknown}): string[] {
  const found = new Set<string>();
  if (typeof issue.title === 'string') {
    const titleMatch = TITLE_PATTERN.exec(issue.title.trim());
    if (titleMatch) found.add(`${titleMatch[1]}.${titleMatch[2]}.${titleMatch[3]}`);
  }
  if (typeof issue.body === 'string') {
    for (const match of issue.body.matchAll(MARKER_PATTERN)) {
      found.add(`${match[1]}.${match[2]}.${match[3]}`);
    }
  }
  return [...found];
}

function readCompatibility(manifest: CompatibilityManifest): {
  host: string;
  tested: string[];
  maxTested: string;
  piAi: string;
  piCodingAgent: string;
} {
  const host = manifest.omp?.compatibility?.host;
  const tested = manifest.omp?.compatibility?.tested;
  if (typeof host !== 'string' || !host.trim()) {
    throw new Error('Missing omp.compatibility.host in package.json.');
  }
  if (!Array.isArray(tested) || tested.length === 0 || !tested.every(v => typeof v === 'string' && SEMVER_PATTERN.test(v))) {
    throw new Error('Invalid omp.compatibility.tested in package.json.');
  }
  const sortedTested = [...new Set(tested)].sort(compareSemver);
  const maxTested = sortedTested[sortedTested.length - 1];
  const piAi = manifest.devDependencies?.['@oh-my-pi/pi-ai'] ?? 'unpinned';
  const piCodingAgent = manifest.devDependencies?.['@oh-my-pi/pi-coding-agent'] ?? 'unpinned';
  return {host, tested: sortedTested, maxTested, piAi, piCodingAgent};
}

function parseStableRelease(raw: UpstreamRelease): ParsedRelease | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  if (raw.draft !== false || raw.prerelease !== false) return undefined;
  if (typeof raw.tag_name !== 'string') return undefined;
  const match = TAG_PATTERN.exec(raw.tag_name);
  if (!match) return undefined;
  const version = `${match[1]}.${match[2]}.${match[3]}`;
  const tag = `v${version}`;
  const fallbackUrl = `https://github.com/${UPSTREAM_REPO}/releases/tag/${tag}`;
  const htmlUrl =
    typeof raw.html_url === 'string' && raw.html_url.startsWith(UPSTREAM_RELEASE_URL_PREFIX)
      ? raw.html_url
      : fallbackUrl;
  const publishedAt =
    typeof raw.published_at === 'string' && raw.published_at.trim()
      ? raw.published_at.trim()
      : typeof raw.created_at === 'string' && raw.created_at.trim()
        ? raw.created_at.trim()
        : 'unknown';
  const body = typeof raw.body === 'string' ? raw.body : null;
  return {version, tag, htmlUrl, publishedAt, body};
}

/** Keeps contributor names but drops the `@`, so copied upstream notes do not notify anyone. */
export function dropMentions(text: string): string {
  return text.replace(CODE_URL_OR_MENTION_PATTERN, (match, _fence, _ticks, name?: string) => name ?? match);
}

/** Points issue and pull request links at redirect.github.com, which opens the same page without a backlink. */
export function dropBacklinks(text: string): string {
  return text.replace(BACKLINK_URL_PATTERN, 'https://redirect.github.com');
}

function sliceSafeUtf16(text: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (text.length <= maxLength) return text;
  let end = maxLength;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function unclosedFence(text: string): string | undefined {
  let openChar: string | undefined;
  let openLength = 0;
  for (const line of text.split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const marker = match[1];
    const info = match[2].trim();
    if (!openChar) {
      openChar = marker[0];
      openLength = marker.length;
    } else if (marker[0] === openChar && marker.length >= openLength && info === '') {
      openChar = undefined;
      openLength = 0;
    }
  }
  return openChar ? openChar.repeat(openLength) : undefined;
}

export function formatReleaseIssueBody(params: {
  release: ParsedRelease;
  previousVersion: string;
  compatibility: {
    host: string;
    tested: string[];
    piAi: string;
    piCodingAgent: string;
  };
}): string {
  const {release, previousVersion, compatibility} = params;
  const compareUrl = `https://github.com/${UPSTREAM_REPO}/compare/v${previousVersion}...${release.tag}`;
  const testedList = compatibility.tested.map(v => `\`${v}\``).join(', ');
  const sdkPins =
    compatibility.piAi === compatibility.piCodingAgent
      ? `\`${compatibility.piAi}\` (\`@oh-my-pi/pi-ai\` & \`@oh-my-pi/pi-coding-agent\`)`
      : `\`@oh-my-pi/pi-ai\` \`${compatibility.piAi}\`, \`@oh-my-pi/pi-coding-agent\` \`${compatibility.piCodingAgent}\``;

  const prefix = [
    issueMarker(release.version),
    `Upstream Oh My Pi published stable release [${release.tag}](${release.htmlUrl}).`,
    '',
    `- **Release:** [${release.tag}](${release.htmlUrl})`,
    `- **Published:** ${release.publishedAt}`,
    `- **Compare:** [v${previousVersion}...${release.tag}](${compareUrl})`,
    '',
    '## Current compatibility status',
    '',
    `- **Minimum host (\`omp.compatibility.host\`):** \`${compatibility.host}\``,
    `- **Tested hosts (\`omp.compatibility.tested\`):** ${testedList}`,
    `- **Pinned SDKs:** ${sdkPins}`,
    '',
    '## Review checklist',
    '',
    '- [ ] Review upstream release notes and diff for provider, SDK, or CLI breaking changes',
    `- [ ] Confirm matching \`@oh-my-pi/pi-ai@${release.version}\` and \`@oh-my-pi/pi-coding-agent@${release.version}\` npm releases`,
    '- [ ] Update SDK pins, lockfile, and `omp.compatibility.tested` in `package.json`',
    `- [ ] Run unit tests, typecheck, integration tests, and packed CLI smoke against OMP \`${release.version}\``,
    '- [ ] Update `docs/compatibility.md` if behavior or host boundaries changed',
    '',
    '## Release notes',
    '',
  ].join('\n');

  const normalizedNotes = release.body ? release.body.replace(/\r\n?/g, '\n').trim() : '';
  const notes = dropMentions(dropBacklinks(normalizedNotes)) || '_No release notes were provided for this release._';

  const fullBody = `${prefix}${notes}`;
  if (fullBody.length <= MAX_ISSUE_BODY_LENGTH) return fullBody;

  const notice =
    `\n\n---\n\n_Release notes were truncated to fit GitHub's ${MAX_ISSUE_BODY_LENGTH.toLocaleString('en-US')}-character issue body limit. ` +
    `Read the full notes at ${release.htmlUrl}._`;
  const budget = MAX_ISSUE_BODY_LENGTH - prefix.length - notice.length;
  if (budget <= 0) return sliceSafeUtf16(`${prefix}${notice}`, MAX_ISSUE_BODY_LENGTH);

  let snippet = sliceSafeUtf16(notes, budget).trimEnd();
  const fence = unclosedFence(snippet);
  if (fence) {
    const fencedBudget = budget - fence.length - 1;
    snippet = sliceSafeUtf16(notes, Math.max(0, fencedBudget)).trimEnd();
    const remainingFence = unclosedFence(snippet);
    if (remainingFence && prefix.length + snippet.length + 1 + remainingFence.length + notice.length <= MAX_ISSUE_BODY_LENGTH) {
      snippet = `${snippet}\n${remainingFence}`;
    }
  }

  // Truncation can cut a code span open and expose its contents as text.
  return `${prefix}${dropMentions(snippet)}${notice}`;
}

export async function watchOmpReleases(options: WatchOptions): Promise<WatchResult> {
  const {repo, manifest, fetchImpl = fetch, token, dryRun = false, log = console.log} = options;
  if (!REPO_PATTERN.test(repo)) {
    throw new Error('Invalid repository identifier.');
  }
  if (!dryRun && !token) {
    throw new Error('GITHUB_TOKEN is required when dry_run is false.');
  }

  const compatibility = readCompatibility(manifest);
  const {maxTested} = compatibility;

  async function request(url: string, init?: {method?: string; body?: object}): Promise<Response> {
    const parsed = new URL(url);
    const headers = new Headers({
      accept: 'application/vnd.github+json',
      'x-github-api-version': GITHUB_API_VERSION,
      'user-agent': 'omp-omniroute-release-watch',
    });
    if (token && parsed.origin === GITHUB_API_ORIGIN) {
      headers.set('authorization', `Bearer ${token}`);
    }
    if (init?.body) {
      headers.set('content-type', 'application/json');
    }
    return fetchImpl(url, {
      method: init?.method ?? 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      ...(init?.body ? {body: JSON.stringify(init.body)} : {}),
    });
  }

  async function requestJson(url: string, init?: {method?: string; body?: object}): Promise<any> {
    const response = await request(url, init);
    if (!response.ok) {
      throw new Error(`GitHub API request failed (HTTP ${response.status}).`);
    }
    try {
      return await response.json();
    } catch {
      throw new Error('Invalid JSON response from GitHub API.');
    }
  }

  const upstreamRaw = await requestJson(`${GITHUB_API_ORIGIN}/repos/${UPSTREAM_REPO}/releases?per_page=10`);
  if (!Array.isArray(upstreamRaw)) {
    throw new Error('Invalid upstream releases response.');
  }

  const stableByVersion = new Map<string, ParsedRelease>();
  for (const item of upstreamRaw) {
    const parsed = parseStableRelease(item);
    if (parsed && !stableByVersion.has(parsed.version)) {
      stableByVersion.set(parsed.version, parsed);
    }
  }

  const targets = [...stableByVersion.values()]
    .filter(release => compareSemver(release.version, maxTested) > 0)
    .sort((a, b) => compareSemver(a.version, b.version));

  if (targets.length === 0) {
    log(`No untested stable OMP releases newer than v${maxTested}.`);
    return {maxTested, candidates: [], skipped: [], created: [], dryRun};
  }

  const existingVersions = new Set<string>();
  const pageSize = 100;
  const labeledMaxPages = 10;
  const fallbackMaxPages = 5;
  const repoApi = `${GITHUB_API_ORIGIN}/repos/${repo}`;

  // Primary scan: all open & closed issues carrying the omp-release label.
  for (let page = 1; page <= labeledMaxPages; page++) {
    const issues = await requestJson(
      `${repoApi}/issues?state=all&labels=${encodeURIComponent(RELEASE_LABEL)}&sort=created&direction=desc&per_page=${pageSize}&page=${page}`,
    );
    if (!Array.isArray(issues) || issues.length > pageSize) {
      throw new Error('Invalid repository issues response.');
    }
    for (const issue of issues) {
      if (!issue || typeof issue !== 'object' || issue.pull_request) continue;
      for (const version of extractVersionsFromIssue(issue)) existingVersions.add(version);
    }
    if (issues.length < pageSize) break;
    if (page === labeledMaxPages) {
      throw new Error('Issue deduplication scan incomplete: reached page limit for omp-release issues.');
    }
  }

  // Fallback scan: catch unlabeled open or closed issues matching the marker or title.
  const remainingTargets = () => targets.filter(release => !existingVersions.has(release.version));
  if (remainingTargets().length > 0) {
    for (let page = 1; page <= fallbackMaxPages; page++) {
      const issues = await requestJson(
        `${repoApi}/issues?state=all&sort=created&direction=desc&per_page=${pageSize}&page=${page}`,
      );
      if (!Array.isArray(issues) || issues.length > pageSize) {
        throw new Error('Invalid repository issues response.');
      }
      for (const issue of issues) {
        if (!issue || typeof issue !== 'object' || issue.pull_request) continue;
        for (const version of extractVersionsFromIssue(issue)) existingVersions.add(version);
      }
      if (issues.length < pageSize || remainingTargets().length === 0) break;
    }
  }

  const skipped: string[] = [];
  const toCreate: ParsedRelease[] = [];
  for (const release of targets) {
    if (existingVersions.has(release.version)) {
      skipped.push(release.version);
      log(`Skipping ${release.tag}: tracking issue already exists.`);
    } else {
      toCreate.push(release);
    }
  }

  if (toCreate.length === 0) {
    return {
      maxTested,
      candidates: targets.map(release => release.version),
      skipped,
      created: [],
      dryRun,
    };
  }

  if (!dryRun) {
    const labelResponse = await request(`${repoApi}/labels`, {method: 'POST', body: LABEL_CONFIG});
    if (labelResponse.status === 422) {
      const payload = await labelResponse.json().catch(() => null);
      const errors = Array.isArray(payload?.errors) ? payload.errors : [];
      if (errors.length > 0 && !errors.some((entry: any) => entry?.code === 'already_exists')) {
        throw new Error('Failed to create omp-release label (HTTP 422).');
      }
    } else if (!labelResponse.ok) {
      throw new Error(`Failed to create omp-release label (HTTP ${labelResponse.status}).`);
    }
  }

  const knownVersions = [...new Set([maxTested, ...stableByVersion.keys()])].sort(compareSemver);
  const created: CreatedIssueSummary[] = [];

  for (const release of toCreate) {
    const prevCandidates = knownVersions.filter(version => compareSemver(version, release.version) < 0);
    const previousVersion = prevCandidates[prevCandidates.length - 1] ?? maxTested;
    const title = issueTitle(release.version);
    const body = formatReleaseIssueBody({release, previousVersion, compatibility});

    if (dryRun) {
      log(`[dry-run] Would create issue: ${title} (${body.length} chars)`);
      created.push({version: release.version, tag: release.tag, title, body, dryRun: true});
      continue;
    }

    const issue = await requestJson(`${repoApi}/issues`, {
      method: 'POST',
      body: {title, body, labels: [RELEASE_LABEL]},
    });
    const issueNumber = Number.isSafeInteger(issue?.number) ? issue.number : undefined;
    log(`Created issue${issueNumber ? ` #${issueNumber}` : ''}: ${title}`);
    created.push({version: release.version, tag: release.tag, title, body, issueNumber, dryRun: false});
  }

  return {
    maxTested,
    candidates: targets.map(release => release.version),
    skipped,
    created,
    dryRun,
  };
}

if (import.meta.main) {
  const {GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_REF, GITHUB_EVENT_NAME, DRY_RUN} = process.env;
  if (DRY_RUN !== undefined && DRY_RUN !== '' && DRY_RUN !== 'true' && DRY_RUN !== 'false') {
    throw new Error('Invalid DRY_RUN value; expected "true" or "false".');
  }
  const dryRun = DRY_RUN === 'true';
  if (!GITHUB_REPOSITORY || !REPO_PATTERN.test(GITHUB_REPOSITORY)) {
    throw new Error('Expected a valid GITHUB_REPOSITORY.');
  }
  if (GITHUB_EVENT_NAME !== 'schedule' && GITHUB_EVENT_NAME !== 'workflow_dispatch') {
    throw new Error('Expected a schedule or workflow_dispatch event.');
  }
  if (!dryRun && GITHUB_REF !== 'refs/heads/main') {
    throw new Error('Creating OMP release issues is restricted to refs/heads/main.');
  }
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as CompatibilityManifest;
  await watchOmpReleases({
    repo: GITHUB_REPOSITORY,
    manifest,
    fetchImpl: fetch,
    token: GITHUB_TOKEN || undefined,
    dryRun,
  });
}
