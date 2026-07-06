'use strict';

const API = 'https://api.github.com';

const shortSha = (sha) => (sha || '').slice(0, 7);

/**
 * GitHub REST client + project-state derivation for the sidebar.
 *
 * For every open PR of every configured repo it derives a state pipeline:
 *   claude (working/done/human) → checks (running/passed/failed) →
 *   preview (none/building/ready/failed) → review (none/commented/approved/changes)
 *
 * Vercel preview URLs are discovered in priority order:
 *   1. GitHub Deployments API (the official Vercel integration creates a
 *      deployment per commit; its success status carries environment_url)
 *   2. vercel[bot] PR comment ("Visit Preview" link)
 *   3. Legacy commit status with a vercel context (target_url)
 *
 * Enrichment (checks/reviews/preview — 4-6 API calls per PR) is cached per
 * head SHA with a TTL so polling stays well inside the 5000 req/h limit.
 * The selected PR is always refreshed.
 */
class GitHub {
  constructor(token) {
    this.token = token;
    this.rateLimit = null;
    this.cache = new Map(); // prKey -> { headSha, fetchedAt, enrich }
  }

  async api(path, { raw = false } = {}) {
    const res = await fetch(API + path, {
      headers: {
        Accept: raw ? 'application/vnd.github.v3.diff' : 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'aidektop',
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
    });
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (remaining != null) {
      this.rateLimit = {
        remaining: Number(remaining),
        limit: Number(res.headers.get('x-ratelimit-limit') || 5000),
      };
    }
    if (!res.ok) {
      const err = new Error(`GitHub ${res.status} on ${path}`);
      err.status = res.status;
      throw err;
    }
    return raw ? res.text() : res.json();
  }

  async checksFor(owner, name, sha) {
    const [runsRes, combined] = await Promise.all([
      this.api(`/repos/${owner}/${name}/commits/${sha}/check-runs?per_page=100`).catch(() => null),
      this.api(`/repos/${owner}/${name}/commits/${sha}/status`).catch(() => null),
    ]);
    let passed = 0;
    let failed = 0;
    let running = 0;
    for (const r of runsRes?.check_runs || []) {
      if (r.status !== 'completed') running++;
      else if (['success', 'neutral', 'skipped'].includes(r.conclusion)) passed++;
      else failed++;
    }
    let vercelStatus = null;
    for (const s of combined?.statuses || []) {
      if (/vercel/i.test(s.context || '')) {
        // Vercel's deployment progress is reported via the preview stage, not CI
        if (!vercelStatus || s.state !== 'pending') vercelStatus = s;
        continue;
      }
      if (s.state === 'pending') running++;
      else if (s.state === 'success') passed++;
      else failed++;
    }
    const total = passed + failed + running;
    const state = total === 0 ? 'none' : failed ? 'failed' : running ? 'running' : 'passed';
    return { total, passed, failed, running, state, vercelStatus };
  }

  async reviewFor(owner, name, number) {
    const reviews = await this.api(`/repos/${owner}/${name}/pulls/${number}/reviews?per_page=100`).catch(() => []);
    const latestByUser = new Map();
    for (const r of reviews) {
      if (!r.user?.login) continue;
      if (['APPROVED', 'CHANGES_REQUESTED'].includes(r.state)) latestByUser.set(r.user.login, r.state);
    }
    const states = [...latestByUser.values()];
    if (states.includes('CHANGES_REQUESTED')) return 'changes';
    if (states.includes('APPROVED')) return 'approved';
    return reviews.length ? 'commented' : 'none';
  }

  async previewFor(owner, name, pr, vercelStatus) {
    // 1) Deployments API — canonical for the Vercel GitHub integration
    const deployments = await this.api(`/repos/${owner}/${name}/deployments?sha=${pr.head.sha}&per_page=10`).catch(() => []);
    let building = false;
    let failed = false;
    for (const d of deployments.slice(0, 3)) {
      const statuses = await this.api(`/repos/${owner}/${name}/deployments/${d.id}/statuses?per_page=10`).catch(() => []);
      const success = statuses.find((s) => s.state === 'success' && (s.environment_url || s.target_url));
      if (success) {
        return {
          state: 'ready',
          url: success.environment_url || success.target_url,
          deployKey: `deployment-${d.id}`,
          environment: d.environment || 'Preview',
        };
      }
      if (statuses.some((s) => ['error', 'failure'].includes(s.state))) failed = true;
      else building = true;
    }
    if (building) return { state: 'building', url: null, deployKey: null };

    // 2) vercel[bot] comment fallback ("Visit Preview" link)
    const comments = await this.api(`/repos/${owner}/${name}/issues/${pr.number}/comments?per_page=50`).catch(() => []);
    for (let i = comments.length - 1; i >= 0; i--) {
      const c = comments[i];
      if (!/vercel/i.test(c.user?.login || '')) continue;
      const m =
        c.body?.match(/\[Visit Preview\]\((https?:[^\s)]+)\)/i) ||
        c.body?.match(/(https?:\/\/[a-z0-9][a-z0-9-]*\.vercel\.app[^\s)\]<>"']*)/i);
      if (m) return { state: 'ready', url: m[1], deployKey: `comment-${c.id}-${shortSha(pr.head.sha)}` };
    }

    // 3) Legacy commit status fallback
    if (vercelStatus) {
      if (vercelStatus.state === 'success' && vercelStatus.target_url) {
        return { state: 'ready', url: vercelStatus.target_url, deployKey: `status-${vercelStatus.id}` };
      }
      if (vercelStatus.state === 'pending') return { state: 'building', url: null, deployKey: null };
      return { state: 'failed', url: null, deployKey: null };
    }
    if (failed) return { state: 'failed', url: null, deployKey: null };
    return { state: 'none', url: null, deployKey: null };
  }

  claudeInfo(pr) {
    const branch = pr.head?.ref || '';
    const involved =
      /^claude\//i.test(branch) ||
      /claude/i.test(pr.user?.login || '') ||
      /claude code/i.test(pr.body || '');
    if (!involved) return { involved: false, state: 'human' };
    return { involved: true, state: pr.draft ? 'working' : 'done' };
  }

  async enrichPR(owner, name, pr, { force = false, ttlMs = 150000 } = {}) {
    const key = `${owner}/${name}#${pr.number}`;
    const cached = this.cache.get(key);
    const fresh =
      cached &&
      cached.headSha === pr.head.sha &&
      Date.now() - cached.fetchedAt < ttlMs;
    if (!force && fresh) return cached.enrich;

    const checks = await this.checksFor(owner, name, pr.head.sha);
    const [review, preview] = await Promise.all([
      this.reviewFor(owner, name, pr.number),
      this.previewFor(owner, name, pr, checks.vercelStatus),
    ]);
    const enrich = { checks, review, preview };
    this.cache.set(key, { headSha: pr.head.sha, fetchedAt: Date.now(), enrich });
    return enrich;
  }

  async pollRepos(repoFullNames, { selectedKey = null, ttlMs = 150000, forceSelected = false } = {}) {
    const repos = await Promise.all(
      repoFullNames.map(async (fullName) => {
        const [owner, name] = fullName.split('/');
        if (!owner || !name) return { fullName, error: 'Use the owner/name format', prs: [] };
        try {
          const pulls = await this.api(
            `/repos/${owner}/${name}/pulls?state=open&per_page=15&sort=updated&direction=desc`
          );
          const prs = await Promise.all(
            pulls.map(async (pr) => {
              const key = `${owner}/${name}#${pr.number}`;
              let enrich = { checks: { state: 'none', total: 0, passed: 0, failed: 0, running: 0 }, review: 'none', preview: { state: 'none', url: null, deployKey: null } };
              try {
                enrich = await this.enrichPR(owner, name, pr, {
                  force: forceSelected && key === selectedKey,
                  ttlMs: key === selectedKey ? 0 : ttlMs,
                });
              } catch (err) {
                console.error(`[github] enrich failed for ${key}:`, err.message);
              }
              return {
                key,
                owner,
                name,
                repo: fullName,
                number: pr.number,
                title: pr.title,
                branch: pr.head?.ref || '',
                baseBranch: pr.base?.ref || '',
                author: pr.user?.login || '',
                authorAvatar: pr.user?.avatar_url || '',
                draft: !!pr.draft,
                updatedAt: pr.updated_at,
                createdAt: pr.created_at,
                htmlUrl: pr.html_url,
                headSha: pr.head?.sha || '',
                headShaShort: shortSha(pr.head?.sha),
                claude: this.claudeInfo(pr),
                checks: enrich.checks
                  ? { total: enrich.checks.total, passed: enrich.checks.passed, failed: enrich.checks.failed, running: enrich.checks.running, state: enrich.checks.state }
                  : enrich.checks,
                review: enrich.review,
                preview: enrich.preview,
              };
            })
          );
          return { fullName, prs };
        } catch (err) {
          return { fullName, error: err.message, prs: [] };
        }
      })
    );
    return { repos, rateLimit: this.rateLimit };
  }

  async prDiff(owner, name, number, maxChars = 45000) {
    const diff = await this.api(`/repos/${owner}/${name}/pulls/${number}`, { raw: true });
    if (diff.length <= maxChars) return diff;
    return `${diff.slice(0, maxChars)}\n\n… (diff truncated at ${maxChars} characters)`;
  }
}

/* UMD: CommonJS for the Electron main process, global for the web app */
if (typeof module !== 'undefined' && module.exports) module.exports = GitHub;
else (typeof window !== 'undefined' ? window : globalThis).GitHubCore = GitHub;
