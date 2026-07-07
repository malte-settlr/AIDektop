'use strict';

/**
 * Client for Cursor's Background Agents API (https://api.cursor.com).
 *
 * Auth is an API key from cursor.com/dashboard → Integrations → API Keys —
 * that is Cursor's real integration method (there is no end-user OAuth).
 * The API is not CORS-enabled, so in the browser this client talks to the
 * app's same-origin proxy at /api/cursor/* which forwards the Authorization
 * header; under Node it hits api.cursor.com directly.
 *
 * Endpoints used (v0): GET /me, GET /models, GET/POST /agents,
 * GET /agents/{id}, GET /agents/{id}/conversation, POST /agents/{id}/followup,
 * DELETE /agents/{id}. Field access is defensive — the API is young and
 * shapes may grow.
 */

const NODE_BASE = 'https://api.cursor.com';
const BROWSER_BASE = '/api/cursor';

class Cursor {
  constructor(key, { baseUrl } = {}) {
    this.key = key;
    this.baseUrl = baseUrl || (typeof window !== 'undefined' ? BROWSER_BASE : NODE_BASE);
  }

  async api(path, { method = 'GET', body } = {}) {
    const res = await fetch(this.baseUrl + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.key}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      let detail = '';
      try {
        const j = await res.json();
        detail = j?.error?.message || j?.error || j?.message || '';
      } catch {
        // non-JSON error body
      }
      const err = new Error(`Cursor API ${res.status}${detail ? `: ${detail}` : ''}`);
      err.status = res.status;
      throw err;
    }
    if (res.status === 204) return {};
    return res.json();
  }

  me() {
    return this.api('/v0/me');
  }

  models() {
    return this.api('/v0/models');
  }

  async listAgents(limit = 30) {
    const data = await this.api(`/v0/agents?limit=${limit}`);
    const raw = data?.agents || data?.items || (Array.isArray(data) ? data : []);
    return raw.map((a) => Cursor.normalizeAgent(a));
  }

  async agent(id) {
    return Cursor.normalizeAgent(await this.api(`/v0/agents/${encodeURIComponent(id)}`));
  }

  async conversation(id) {
    const data = await this.api(`/v0/agents/${encodeURIComponent(id)}/conversation`);
    const raw = data?.messages || [];
    return raw
      .map((m) => ({
        id: m.id || '',
        role: /user/i.test(m.type || m.role || '') ? 'user' : 'assistant',
        text: m.text || m.content || '',
      }))
      .filter((m) => m.text);
  }

  /**
   * Launch a background agent on a repository.
   * `repository` is the full GitHub URL; `ref` the branch to start from.
   */
  async launch({ repository, ref, prompt, model, branchName, autoCreatePr }) {
    const body = {
      prompt: { text: prompt },
      source: { repository, ...(ref ? { ref } : {}) },
    };
    if (model) body.model = model;
    if (branchName || autoCreatePr != null) {
      body.target = {
        ...(branchName ? { branchName } : {}),
        ...(autoCreatePr != null ? { autoCreatePr } : {}),
      };
    }
    return Cursor.normalizeAgent(await this.api('/v0/agents', { method: 'POST', body }));
  }

  followup(id, text) {
    return this.api(`/v0/agents/${encodeURIComponent(id)}/followup`, {
      method: 'POST',
      body: { prompt: { text } },
    });
  }

  remove(id) {
    return this.api(`/v0/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  static normalizeStatus(status) {
    const s = String(status || '').toUpperCase();
    if (['CREATING', 'PENDING', 'QUEUED'].includes(s)) return 'starting';
    if (['RUNNING', 'IN_PROGRESS'].includes(s)) return 'working';
    if (['FINISHED', 'COMPLETED', 'DONE'].includes(s)) return 'done';
    if (['ERROR', 'FAILED'].includes(s)) return 'error';
    if (['EXPIRED', 'CANCELLED', 'CANCELED'].includes(s)) return 'expired';
    return s ? s.toLowerCase() : 'unknown';
  }

  static normalizeAgent(a) {
    if (!a || typeof a !== 'object') return null;
    const source = a.source || {};
    const target = a.target || {};
    const repoUrl = source.repository || '';
    const repoMatch = String(repoUrl).match(/github\.com\/([\w.-]+\/[\w.-]+)/i);
    return {
      id: a.id || '',
      name: a.name || a.summary || '',
      status: Cursor.normalizeStatus(a.status),
      rawStatus: a.status || '',
      repository: repoUrl,
      repoFullName: repoMatch ? repoMatch[1].replace(/\.git$/i, '') : '',
      sourceRef: source.ref || '',
      branchName: target.branchName || '',
      prUrl: target.prUrl || target.pullRequestUrl || '',
      url: target.url || a.url || '',
      summary: a.summary || '',
      createdAt: a.createdAt || a.created_at || null,
    };
  }

  /** Find the agent working on a given PR (by PR URL, branch, or repo+branch). */
  static agentForPr(agents, pr) {
    if (!agents?.length || !pr) return null;
    return (
      agents.find((a) => a.prUrl && a.prUrl === pr.htmlUrl) ||
      agents.find((a) => a.branchName && a.branchName === pr.branch && (!a.repoFullName || a.repoFullName.toLowerCase() === pr.repo.toLowerCase())) ||
      agents.find((a) => a.sourceRef === pr.branch && a.repoFullName.toLowerCase() === pr.repo.toLowerCase()) ||
      null
    );
  }
}

/* UMD: CommonJS for Node (server, tests), global for the web app */
if (typeof module !== 'undefined' && module.exports) module.exports = Cursor;
else (typeof window !== 'undefined' ? window : globalThis).CursorCore = Cursor;
