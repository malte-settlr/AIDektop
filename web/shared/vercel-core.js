'use strict';

/**
 * Client for the Vercel REST API (https://api.vercel.com).
 *
 * Auth is a "Sign in with Vercel" OAuth access token (or a personal token from
 * vercel.com/account/tokens). The API isn't CORS-enabled and the token must not
 * be exposed to the page, so in the browser this client talks to the app's
 * same-origin /api/vercel/* proxy, which forwards the Authorization header;
 * under Node it hits api.vercel.com directly.
 *
 * When the token belongs to a Vercel *team*, every request must carry
 * ?teamId=…; that value comes back from the OAuth exchange and is passed in.
 *
 * Used for: the signed-in identity, and resolving a PR's live preview
 * deployment (state + URL) straight from Vercel — more reliable than inferring
 * it from GitHub's Deployments API.
 */

// Prefixed to avoid colliding with other shared-core files, which are loaded
// as classic <script>s sharing one global scope (no module isolation).
const VERCEL_NODE_BASE = 'https://api.vercel.com';
const VERCEL_BROWSER_BASE = '/api/vercel';

class Vercel {
  constructor(token, { teamId = '', baseUrl } = {}) {
    this.token = token;
    this.teamId = teamId || '';
    this.baseUrl = baseUrl || (typeof window !== 'undefined' ? VERCEL_BROWSER_BASE : VERCEL_NODE_BASE);
    this._projects = null; // { fetchedAt, list }
  }

  async api(path, params = {}) {
    const q = new URLSearchParams(params);
    if (this.teamId) q.set('teamId', this.teamId);
    const qs = q.toString();
    const res = await fetch(`${this.baseUrl}/${path}${qs ? `?${qs}` : ''}`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) {
      let detail = '';
      try {
        const j = await res.json();
        detail = j?.error?.message || j?.error || j?.message || '';
      } catch {
        // non-JSON error body
      }
      const err = new Error(`Vercel API ${res.status}${detail ? `: ${detail}` : ''}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  async user() {
    const data = await this.api('v2/user');
    const u = data?.user || data || {};
    return { username: u.username || '', name: u.name || u.username || '', email: u.email || '' };
  }

  async projects({ ttlMs = 120000 } = {}) {
    if (this._projects && Date.now() - this._projects.fetchedAt < ttlMs) return this._projects.list;
    const data = await this.api('v9/projects', { limit: '100' });
    const list = (data?.projects || []).map((p) => ({
      id: p.id,
      name: p.name,
      repo: p.link && p.link.type === 'github' && p.link.org && p.link.repo ? `${p.link.org}/${p.link.repo}` : '',
    }));
    this._projects = { fetchedAt: Date.now(), list };
    return list;
  }

  static normalizeState(state) {
    const s = String(state || '').toUpperCase();
    if (s === 'READY') return 'ready';
    if (s === 'ERROR') return 'failed';
    if (['CANCELED', 'DELETED'].includes(s)) return 'none';
    if (['BUILDING', 'QUEUED', 'INITIALIZING'].includes(s)) return 'building';
    return s ? 'building' : 'none';
  }

  /**
   * Newest deployment for a project on a given branch, in the same shape as
   * github-core's preview: { state, url, deployKey, inspectorUrl }.
   */
  async latestDeployment({ projectId, branch }) {
    const data = await this.api('v6/deployments', { projectId, limit: '20' });
    const deployments = data?.deployments || [];
    const onBranch = branch ? deployments.filter((d) => (d.meta?.githubCommitRef || '') === branch) : deployments;
    const pick = (onBranch.length ? onBranch : deployments)[0];
    if (!pick) return { state: 'none', url: null, deployKey: null };
    return {
      state: Vercel.normalizeState(pick.state || pick.readyState),
      url: pick.url ? `https://${pick.url}` : null,
      deployKey: pick.uid ? `vercel-${pick.uid}` : null,
      inspectorUrl: pick.inspectorUrl || null,
    };
  }

  /** Resolve a PR (repo + branch) to its Vercel preview, or null if no project. */
  async previewForPr(pr) {
    const projects = await this.projects();
    const project = projects.find((p) => p.repo && p.repo.toLowerCase() === pr.repo.toLowerCase());
    if (!project) return null;
    const preview = await this.latestDeployment({ projectId: project.id, branch: pr.branch });
    return { ...preview, projectId: project.id, projectName: project.name };
  }
}

/* UMD: CommonJS for Node (server, tests), global for the web app */
if (typeof module !== 'undefined' && module.exports) module.exports = Vercel;
else (typeof window !== 'undefined' ? window : globalThis).VercelCore = Vercel;
