import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parse} from 'yaml';
import {
  MAX_ISSUE_BODY_LENGTH,
  RELEASE_LABEL,
  UPSTREAM_REPO,
  compareSemver,
  dropBacklinks,
  dropMentions,
  extractVersionsFromIssue,
  formatReleaseIssueBody,
  issueMarker,
  issueTitle,
  watchOmpReleases,
  type CompatibilityManifest,
  type UpstreamRelease,
} from './omp-release-watch.ts';

const REPO = 'Actu4l-Human/omp-omniroute';
const TOKEN = 'fixture-release-watch-token';
const AI_SDK = '@oh-my-pi/pi-ai';
const AGENT_SDK = '@oh-my-pi/pi-coding-agent';

function makeManifest(overrides?: Partial<CompatibilityManifest>): CompatibilityManifest {
  return {
    devDependencies: {
      [AI_SDK]: '19.8.12',
      [AGENT_SDK]: '19.8.12',
    },
    omp: {
      compatibility: {
        host: '>=19.8.10',
        tested: ['19.8.10', '19.8.11', '19.8.12'],
      },
    },
    ...overrides,
  };
}

function makeRelease(
  tag: string,
  overrides?: Partial<UpstreamRelease>,
): UpstreamRelease {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: `https://github.com/${UPSTREAM_REPO}/releases/tag/${tag}`,
    published_at: '2026-04-20T12:00:00Z',
    body: `### Highlights\n- Shipped ${tag}`,
    ...overrides,
  };
}

interface MockGitHubOptions {
  releases: UpstreamRelease[];
  labeledIssuePages?: (page: number) => Response;
  allIssuePages?: (page: number) => Response;
  labelResponse?: () => Response;
  createIssueResponse?: (payload: any, index: number) => Response;
  expectToken?: string | null;
}

function createMockGitHub(options: MockGitHubOptions) {
  const requests: {method: string; url: string; body?: any}[] = [];
  const labelPosts: any[] = [];
  const issuePosts: any[] = [];
  const expectToken = options.expectToken === undefined ? TOKEN : options.expectToken;

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(request.redirect, 'error');
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(request.headers.get('accept'), 'application/vnd.github+json');
    assert.equal(request.headers.get('x-github-api-version'), '2022-11-28');
    if (expectToken === null) {
      assert.equal(request.headers.has('authorization'), false);
    } else {
      assert.equal(request.headers.get('authorization'), `Bearer ${expectToken}`);
    }

    const parsedBody = request.method === 'POST' ? await request.json() : undefined;
    requests.push({method: request.method, url: request.url, body: parsedBody});

    if (request.method === 'GET' && url.pathname === `/repos/${UPSTREAM_REPO}/releases`) {
      assert.equal(url.searchParams.get('per_page'), '10');
      return Response.json(options.releases);
    }

    if (request.method === 'GET' && url.pathname === `/repos/${REPO}/issues`) {
      assert.equal(url.searchParams.get('state'), 'all');
      assert.equal(url.searchParams.get('per_page'), '100');
      const page = Number(url.searchParams.get('page') ?? '1');
      assert.ok(Number.isSafeInteger(page) && page >= 1);
      const label = url.searchParams.get('labels');
      if (label === RELEASE_LABEL) {
        return options.labeledIssuePages ? options.labeledIssuePages(page) : Response.json([]);
      }
      assert.equal(label, null);
      return options.allIssuePages ? options.allIssuePages(page) : Response.json([]);
    }

    if (request.method === 'POST' && url.pathname === `/repos/${REPO}/labels`) {
      labelPosts.push(parsedBody);
      return options.labelResponse
        ? options.labelResponse()
        : Response.json({name: RELEASE_LABEL}, {status: 201});
    }

    if (request.method === 'POST' && url.pathname === `/repos/${REPO}/issues`) {
      issuePosts.push(parsedBody);
      const index = issuePosts.length;
      return options.createIssueResponse
        ? options.createIssueResponse(parsedBody, index)
        : Response.json({number: 100 + index, title: parsedBody.title}, {status: 201});
    }

    assert.fail(`Unexpected request: ${request.method} ${request.url}`);
  };

  return {fetchImpl: fetchImpl as typeof fetch, requests, labelPosts, issuePosts};
}

test('filters out draft, prerelease, and non-semver tags and skips versions <= max(tested)', async () => {
  const mock = createMockGitHub({
    releases: [
      makeRelease('v19.9.0', {draft: true}),
      makeRelease('v19.9.1', {prerelease: true}),
      makeRelease('v19.9.2-rc.1'),
      makeRelease('19.9.3'),
      makeRelease('v19.09.4'),
      makeRelease('v19.9'),
      makeRelease('v19.9.5+build.1'),
      makeRelease('latest'),
      makeRelease('v19.8.12'),
      makeRelease('v19.8.11'),
      makeRelease('v19.8.2'),
    ],
  });

  const result = await watchOmpReleases({
    repo: REPO,
    manifest: makeManifest(),
    fetchImpl: mock.fetchImpl,
    token: TOKEN,
    log: () => {},
  });

  assert.equal(result.maxTested, '19.8.12');
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.created, []);
  // Only the upstream releases GET should be called when there are no new targets.
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.labelPosts.length, 0);
  assert.equal(mock.issuePosts.length, 0);
});

test('computes max(tested) numerically even when omp.compatibility.tested is unsorted', async () => {
  const mock = createMockGitHub({
    releases: [
      makeRelease('v19.10.1'),
      makeRelease('v19.10.0'),
      makeRelease('v19.9.9'),
    ],
  });

  const manifest = makeManifest({
    omp: {
      compatibility: {
        host: '>=19.8.10',
        tested: ['19.8.12', '19.10.0', '19.8.10'],
      },
    },
  });

  const result = await watchOmpReleases({
    repo: REPO,
    manifest,
    fetchImpl: mock.fetchImpl,
    token: TOKEN,
    log: () => {},
  });

  assert.equal(result.maxTested, '19.10.0');
  assert.deepEqual(result.candidates, ['19.10.1']);
  assert.deepEqual(result.created.map(item => item.version), ['19.10.1']);
  assert.match(mock.issuePosts[0].body, /compare\/v19\.10\.0\.\.\.v19\.10\.1/);
});

test('creates issues oldest-to-newest with chained compare links and complete metadata', async () => {
  const mock = createMockGitHub({
    releases: [
      makeRelease('v19.10.0', {published_at: '2026-04-22T09:00:00Z', body: 'Minor release notes'}),
      makeRelease('v19.8.13', {published_at: '2026-04-20T09:00:00Z', body: 'Patch release notes'}),
      makeRelease('v19.9.0', {published_at: '2026-04-21T09:00:00Z', body: 'Feature release notes'}),
      makeRelease('v19.8.12', {published_at: '2026-04-19T09:00:00Z', body: 'Already tested'}),
    ],
  });

  const result = await watchOmpReleases({
    repo: REPO,
    manifest: makeManifest(),
    fetchImpl: mock.fetchImpl,
    token: TOKEN,
    log: () => {},
  });

  assert.deepEqual(result.candidates, ['19.8.13', '19.9.0', '19.10.0']);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.created.map(item => item.version), ['19.8.13', '19.9.0', '19.10.0']);
  assert.equal(mock.labelPosts.length, 1);
  assert.equal(mock.labelPosts[0].name, RELEASE_LABEL);

  assert.deepEqual(mock.issuePosts.map(post => post.title), [
    'OMP v19.8.13 released',
    'OMP v19.9.0 released',
    'OMP v19.10.0 released',
  ]);
  for (const post of mock.issuePosts) {
    assert.deepEqual(post.labels, [RELEASE_LABEL]);
  }

  const [first, second, third] = mock.issuePosts;
  assert.ok(first.body.startsWith('<!-- omp-release:v19.8.13 -->\n'));
  assert.match(first.body, /https:\/\/github\.com\/can1357\/oh-my-pi\/releases\/tag\/v19\.8\.13/);
  assert.match(first.body, /2026-04-20T09:00:00Z/);
  assert.match(first.body, /https:\/\/github\.com\/can1357\/oh-my-pi\/compare\/v19\.8\.12\.\.\.v19\.8\.13/);
  assert.match(first.body, /`>=19\.8\.10`/);
  assert.match(first.body, /`19\.8\.10`, `19\.8\.11`, `19\.8\.12`/);
  assert.match(first.body, /`19\.8\.12`/);
  assert.match(first.body, /- \[ \] /);
  assert.match(first.body, /Patch release notes/);

  assert.match(second.body, /https:\/\/github\.com\/can1357\/oh-my-pi\/compare\/v19\.8\.13\.\.\.v19\.9\.0/);
  assert.match(second.body, /Feature release notes/);

  assert.match(third.body, /https:\/\/github\.com\/can1357\/oh-my-pi\/compare\/v19\.9\.0\.\.\.v19\.10\.0/);
  assert.match(third.body, /Minor release notes/);
});

test('deduplicates against open and closed issues by marker and title, including unlabeled fallback, while ignoring PRs', async () => {
  const mock = createMockGitHub({
    releases: [
      makeRelease('v19.8.13'), // open labeled issue with marker (edited title)
      makeRelease('v19.8.14'), // closed labeled issue with marker
      makeRelease('v19.8.15'), // open labeled issue with title only
      makeRelease('v19.8.16'), // closed labeled issue with title only
      makeRelease('v19.8.17'), // unlabeled open issue with marker (fallback)
      makeRelease('v19.8.18'), // unlabeled closed issue with title (fallback)
      makeRelease('v19.8.19'), // only matched by a PR -> must NOT be skipped
    ],
    labeledIssuePages: page => {
      assert.equal(page, 1);
      return Response.json([
        {number: 1, state: 'open', title: 'Custom edited title', body: `${issueMarker('19.8.13')}\nNotes`},
        {number: 2, state: 'closed', title: 'Closed tracking issue', body: `Details\n${issueMarker('19.8.14')}`},
        {number: 3, state: 'open', title: issueTitle('19.8.15'), body: 'No marker here'},
        {number: 4, state: 'closed', title: issueTitle('19.8.16'), body: null},
        {number: 5, state: 'open', title: issueTitle('19.8.19'), body: issueMarker('19.8.19'), pull_request: {url: 'https://api.github.com/repos/x/y/pulls/5'}},
      ]);
    },
    allIssuePages: page => {
      assert.equal(page, 1);
      return Response.json([
        {number: 6, state: 'open', title: 'Unlabeled tracking', body: issueMarker('19.8.17')},
        {number: 7, state: 'closed', title: issueTitle('19.8.18'), body: ''},
        {number: 8, state: 'closed', title: issueTitle('19.8.19'), body: issueMarker('19.8.19'), pull_request: {}},
      ]);
    },
  });

  const result = await watchOmpReleases({
    repo: REPO,
    manifest: makeManifest(),
    fetchImpl: mock.fetchImpl,
    token: TOKEN,
    log: () => {},
  });

  assert.deepEqual(result.skipped, ['19.8.13', '19.8.14', '19.8.15', '19.8.16', '19.8.17', '19.8.18']);
  assert.deepEqual(result.created.map(item => item.version), ['19.8.19']);
  assert.equal(mock.issuePosts.length, 1);
  assert.equal(mock.issuePosts[0].title, 'OMP v19.8.19 released');
});

test('paginates omp-release issues across pages without trusting Link headers and fails closed on page limit', async () => {
  const filler = Array.from({length: 100}, (_, index) => ({
    number: 1000 + index,
    state: 'closed',
    title: `OMP v18.0.${index} released`,
    body: issueMarker(`18.0.${index}`),
  }));
  const misleadingLink = `<https://api.github.com/repos/${REPO}/issues?page=99&hint=secret-link>; rel="next"`;

  const pagesVisited: number[] = [];
  const paginatedMock = createMockGitHub({
    releases: [makeRelease('v19.9.0')],
    labeledIssuePages: page => {
      pagesVisited.push(page);
      if (page === 1) return Response.json(filler, {headers: {link: misleadingLink}});
      assert.equal(page, 2);
      return Response.json([{number: 2000, state: 'closed', title: 'Archived', body: issueMarker('19.9.0')}]);
    },
  });

  const skippedResult = await watchOmpReleases({
    repo: REPO,
    manifest: makeManifest(),
    fetchImpl: paginatedMock.fetchImpl,
    token: TOKEN,
    log: () => {},
  });
  assert.deepEqual(pagesVisited, [1, 2]);
  assert.deepEqual(skippedResult.skipped, ['19.9.0']);
  assert.deepEqual(skippedResult.created, []);

  // When every page is full up to the limit, fail closed with a sanitized message.
  let scanned = 0;
  const overflowMock = createMockGitHub({
    releases: [makeRelease('v19.9.0')],
    labeledIssuePages: page => {
      assert.equal(page, ++scanned);
      return Response.json(filler, {headers: {link: misleadingLink}});
    },
  });

  await assert.rejects(
    watchOmpReleases({
      repo: REPO,
      manifest: makeManifest(),
      fetchImpl: overflowMock.fetchImpl,
      token: TOKEN,
      log: () => {},
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /incomplete/i);
      assert.doesNotMatch(error.message, /secret-link|fixture-release-watch-token|https?:\/\//i);
      return true;
    },
  );
  assert.equal(scanned, 10);
});

test('handles null, empty, and whitespace-only release notes gracefully and sanitizes invalid html_url', () => {
  const compatibility = {
    host: '>=19.8.10',
    tested: ['19.8.10', '19.8.11', '19.8.12'],
    piAi: '19.8.12',
    piCodingAgent: '19.8.12',
  };

  for (const body of [null, '', '   \r\n\t  ']) {
    const rendered = formatReleaseIssueBody({
      release: {
        version: '19.9.0',
        tag: 'v19.9.0',
        htmlUrl: `https://github.com/${UPSTREAM_REPO}/releases/tag/v19.9.0`,
        publishedAt: '2026-04-20T12:00:00Z',
        body,
      },
      previousVersion: '19.8.12',
      compatibility,
    });
    assert.match(rendered, /_No release notes were provided for this release\._/);
    assert.ok(rendered.length <= MAX_ISSUE_BODY_LENGTH);
  }
});

test('drops contributor mentions from upstream notes but keeps names, code, URLs, and package names', () => {
  for (const [input, expected] of [
    ['* fix: a thing by @will-bogusz in https://github.com/can1357/oh-my-pi/pull/1', '* fix: a thing by will-bogusz in https://github.com/can1357/oh-my-pi/pull/1'],
    ['by [@eggpeat](https://github.com/eggpeat)).', 'by [eggpeat](https://github.com/eggpeat)).'],
    ['@first, (@second) **@third** _@fourth_ @fifth.', 'first, (second) **third** _fourth_ fifth.'],
    ['Thanks \\@escaped and @one/@two', 'Thanks escaped and one/two'],
    ['`@smol` and ``a ` @b`` by @author', '`@smol` and ``a ` @b`` by author'],
    ['\\`@notcode\\`', '\\`notcode\\`'],
    ['```ts\n@decorator\n```\nby @author', '```ts\n@decorator\n```\nby author'],
    ['## @oh-my-pi/pi-ai', '## @oh-my-pi/pi-ai'],
    ['pi-ai@19.8.16 me@example.com https://example.com/@user', 'pi-ai@19.8.16 me@example.com https://example.com/@user'],
  ]) {
    assert.equal(dropMentions(input), expected);
  }

  const render = (body: string) =>
    formatReleaseIssueBody({
      release: {
        version: '19.9.0',
        tag: 'v19.9.0',
        htmlUrl: `https://github.com/${UPSTREAM_REPO}/releases/tag/v19.9.0`,
        publishedAt: '2026-04-20T12:00:00Z',
        body,
      },
      previousVersion: '19.8.12',
      compatibility: {host: '>=19.8.10', tested: ['19.8.12'], piAi: '19.8.12', piCodingAgent: '19.8.12'},
    });
  assert.match(render('* fix by @author in x'), /\* fix by author in x$/);
  // A code span cut open by truncation must not leave a live mention behind.
  assert.doesNotMatch(render(`\`${'@user '.repeat(20000)}\``), /@user/);
});

test('sends upstream issue and pull request links through redirect.github.com so they leave no backlink', () => {
  for (const [input, expected] of [
    ['by a in https://github.com/can1357/oh-my-pi/pull/1', 'by a in https://redirect.github.com/can1357/oh-my-pi/pull/1'],
    ['([#2](https://github.com/can1357/oh-my-pi/issues/2))', '([#2](https://redirect.github.com/can1357/oh-my-pi/issues/2))'],
    ['http://www.github.com/a/b/discussions/3#c', 'https://redirect.github.com/a/b/discussions/3#c'],
    ['https://redirect.github.com/a/b/pull/4', 'https://redirect.github.com/a/b/pull/4'],
    ['https://github.com/a/b/compare/v1...v2 https://github.com/a', 'https://github.com/a/b/compare/v1...v2 https://github.com/a'],
  ]) {
    assert.equal(dropBacklinks(input), expected);
  }

  const body = formatReleaseIssueBody({
    release: {
      version: '19.9.0',
      tag: 'v19.9.0',
      htmlUrl: `https://github.com/${UPSTREAM_REPO}/releases/tag/v19.9.0`,
      publishedAt: '2026-04-20T12:00:00Z',
      body: `* fix by @author in https://github.com/${UPSTREAM_REPO}/pull/5`,
    },
    previousVersion: '19.8.12',
    compatibility: {host: '>=19.8.10', tested: ['19.8.12'], piAi: '19.8.12', piCodingAgent: '19.8.12'},
  });
  assert.ok(body.endsWith(`* fix by author in https://redirect.github.com/${UPSTREAM_REPO}/pull/5`));
});

test('truncates oversized release notes safely below 65,536 characters, preserving UTF-16 pairs and closing code fences', () => {
  const compatibility = {
    host: '>=19.8.10',
    tested: ['19.8.10', '19.8.11', '19.8.12'],
    piAi: '19.8.12',
    piCodingAgent: '19.8.12',
  };
  const releaseUrl = `https://github.com/${UPSTREAM_REPO}/releases/tag/v19.9.0`;

  // Plain oversized body with surrogate pairs (emoji) right across the boundary.
  const emojiBody = '🚀'.repeat(40000);
  const emojiIssue = formatReleaseIssueBody({
    release: {
      version: '19.9.0',
      tag: 'v19.9.0',
      htmlUrl: releaseUrl,
      publishedAt: '2026-04-20T12:00:00Z',
      body: emojiBody,
    },
    previousVersion: '19.8.12',
    compatibility,
  });
  assert.ok(emojiIssue.length <= MAX_ISSUE_BODY_LENGTH, `body length ${emojiIssue.length} exceeded limit`);
  assert.ok(emojiIssue.includes(releaseUrl));
  assert.match(emojiIssue, /truncated to fit GitHub's 65,536-character issue body limit/i);
  // Ensure no lone high surrogate was left at the truncation seam.
  for (let i = 0; i < emojiIssue.length; i++) {
    const code = emojiIssue.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = emojiIssue.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `Found unpaired high surrogate at index ${i}`);
      i++;
    }
  }

  // Oversized body truncated inside a fenced code block closes the fence before the notice.
  const fencedBody = `Intro\n\n\`\`\`ts\n${'const x = 1;\n'.repeat(6000)}\`\`\`\n`;
  const fencedIssue = formatReleaseIssueBody({
    release: {
      version: '19.9.0',
      tag: 'v19.9.0',
      htmlUrl: releaseUrl,
      publishedAt: '2026-04-20T12:00:00Z',
      body: fencedBody,
    },
    previousVersion: '19.8.12',
    compatibility,
  });
  assert.ok(fencedIssue.length <= MAX_ISSUE_BODY_LENGTH);
  const fenceMatches = fencedIssue.match(/^```/gm) ?? [];
  assert.equal(fenceMatches.length % 2, 0, 'fenced code block should be balanced after truncation');
  assert.match(fencedIssue, /```\n\n---\n\n_Release notes were truncated/);
});

test('dry_run logs planned issues without creating labels or issues and works without a token', async () => {
  const logs: string[] = [];
  const mock = createMockGitHub({
    releases: [
      makeRelease('v19.9.0', {html_url: 'https://evil.example/phish', published_at: null, created_at: '2026-04-20T10:00:00Z'}),
    ],
    expectToken: null,
  });

  const result = await watchOmpReleases({
    repo: REPO,
    manifest: makeManifest(),
    fetchImpl: mock.fetchImpl,
    dryRun: true,
    log: message => logs.push(message),
  });

  assert.equal(result.dryRun, true);
  assert.equal(result.created.length, 1);
  assert.equal(result.created[0].dryRun, true);
  assert.equal(result.created[0].title, 'OMP v19.9.0 released');
  assert.equal(mock.labelPosts.length, 0);
  assert.equal(mock.issuePosts.length, 0);
  assert.ok(mock.requests.every(req => req.method === 'GET'));
  assert.ok(logs.some(line => line.includes('[dry-run]') && line.includes('OMP v19.9.0 released')));
  // Untrusted html_url must be replaced with canonical upstream GitHub release URL.
  assert.doesNotMatch(result.created[0].body, /evil\.example/);
  assert.match(result.created[0].body, /https:\/\/github\.com\/can1357\/oh-my-pi\/releases\/tag\/v19\.9\.0/);
  assert.match(result.created[0].body, /2026-04-20T10:00:00Z/);
});

test('tolerates HTTP 422 already_exists on label creation and rejects unexpected label errors', async () => {
  for (const labelResponse of [
    () =>
      Response.json(
        {message: 'Validation Failed', errors: [{resource: 'Label', code: 'already_exists', field: 'name'}]},
        {status: 422},
      ),
    () => new Response(null, {status: 422}),
  ]) {
    const mock = createMockGitHub({
      releases: [makeRelease('v19.9.0')],
      labelResponse,
    });
    const result = await watchOmpReleases({
      repo: REPO,
      manifest: makeManifest(),
      fetchImpl: mock.fetchImpl,
      token: TOKEN,
      log: () => {},
    });
    assert.equal(mock.labelPosts.length, 1);
    assert.equal(result.created.length, 1);
  }

  for (const labelResponse of [
    () =>
      Response.json(
        {message: 'Validation Failed', errors: [{resource: 'Label', code: 'invalid', field: 'color'}]},
        {status: 422},
      ),
    () => Response.json({message: 'Internal Server Error'}, {status: 500}),
  ]) {
    const mock = createMockGitHub({
      releases: [makeRelease('v19.9.0')],
      labelResponse,
    });
    await assert.rejects(
      watchOmpReleases({
        repo: REPO,
        manifest: makeManifest(),
        fetchImpl: mock.fetchImpl,
        token: TOKEN,
        log: () => {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /label/i);
        assert.doesNotMatch(error.message, new RegExp(TOKEN));
        return true;
      },
    );
    assert.equal(mock.issuePosts.length, 0);
  }
});

test('semver and marker helpers handle edge cases cleanly', () => {
  assert.ok(compareSemver('19.10.0', '19.8.12') > 0);
  assert.ok(compareSemver('20.0.0', '19.99.99') > 0);
  assert.equal(compareSemver('19.8.12', '19.8.12'), 0);
  assert.throws(() => compareSemver('19.08.12', '19.8.12'));
  assert.deepEqual(
    extractVersionsFromIssue({
      title: 'OMP v19.9.0 released',
      body: 'prefix <!-- omp-release:v19.9.0 --> and <!-- omp-release:v19.9.1 -->',
    }),
    ['19.9.0', '19.9.1'],
  );
});

test('omp-release-watch workflow upholds repository security and scheduling invariants', () => {
  const workflowSource = readFileSync(new URL('../.github/workflows/omp-release-watch.yml', import.meta.url), 'utf8');
  const workflow = parse(workflowSource);
  const sdkMetadata = parse(readFileSync(new URL('../.github/workflows/sdk-metadata.yml', import.meta.url), 'utf8'));

  // Triggers: schedule (every 2 hours) + workflow_dispatch with dry_run boolean default false.
  assert.ok(Array.isArray(workflow.on?.schedule) && workflow.on.schedule.length === 1);
  assert.match(workflow.on.schedule[0].cron, /^\d{1,2} \*\/2 \* \* \*$/);
  assert.equal(workflow.on?.workflow_dispatch?.inputs?.dry_run?.type, 'boolean');
  assert.equal(workflow.on?.workflow_dispatch?.inputs?.dry_run?.default, false);

  // Top-level permissions empty; concurrency prevents overlapping runs.
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.concurrency, {
    group: 'omp-release-watch',
    'cancel-in-progress': false,
  });

  const jobNames = Object.keys(workflow.jobs ?? {});
  assert.deepEqual(jobNames, ['watch-releases']);
  const job = workflow.jobs['watch-releases'];
  assert.deepEqual(job.permissions, {contents: 'read', issues: 'write'});
  assert.ok(typeof job['timeout-minutes'] === 'number' && job['timeout-minutes'] <= 10);

  // Pin every action to a 40-char hex SHA matching sdk-metadata.yml.
  const sdkSteps: any[] = sdkMetadata.jobs['release-metadata'].steps;
  const expectedCheckout = sdkSteps.find(step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')).uses;
  const expectedSetupNode = sdkSteps.find(step => typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node@')).uses;

  const steps: any[] = job.steps;
  assert.ok(Array.isArray(steps) && steps.length >= 3);
  for (const step of steps) {
    if (step.uses) {
      assert.match(step.uses, /^[^@]+@[0-9a-f]{40}$/, `Action must be SHA-pinned: ${step.uses}`);
    }
    if (typeof step.run === 'string') {
      assert.doesNotMatch(step.run, /\$\{\{/, 'Workflow run scripts must not interpolate GitHub expressions');
    }
  }

  const checkout = steps.find(step => step.uses === expectedCheckout);
  assert.ok(checkout, 'Workflow must reuse the pinned actions/checkout SHA from sdk-metadata.yml');
  assert.equal(checkout.with?.['persist-credentials'], false);
  assert.equal(checkout.with?.['sparse-checkout-cone-mode'], false);
  const sparsePaths = String(checkout.with?.['sparse-checkout'] ?? '')
    .trim()
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  assert.deepEqual(sparsePaths, ['/package.json', '/test/omp-release-watch.ts']);

  const setupNode = steps.find(step => step.uses === expectedSetupNode);
  assert.ok(setupNode, 'Workflow must reuse the pinned actions/setup-node SHA from sdk-metadata.yml');
  assert.equal(setupNode.with?.['package-manager-cache'], false);
});
