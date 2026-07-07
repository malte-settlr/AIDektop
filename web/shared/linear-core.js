'use strict';

/**
 * Client for Linear's GraphQL API (https://api.linear.app/graphql).
 *
 * The endpoint is CORS-enabled, so the browser talks to it directly.
 * Two real auth methods, both supported:
 *   - OAuth access token (via the app's /api/auth/linear flow) → "Bearer <token>"
 *   - Personal API key (linear.app → Settings → API) → sent raw, no Bearer
 *
 * Used for: the signed-in viewer, their open issues (sidebar), and resolving
 * the issue linked to a PR (Linear branch names embed the identifier, e.g.
 * malte/eng-123-fix-thing).
 */

const API_URL = 'https://api.linear.app/graphql';

const ISSUE_REF = /\b([A-Za-z][A-Za-z0-9]{1,9}-\d+)\b/;

class Linear {
  constructor(token) {
    this.token = token;
    this.issueCache = new Map(); // identifier -> { fetchedAt, issue|null }
  }

  authHeader() {
    return /^lin_api_/i.test(this.token) ? this.token : `Bearer ${this.token}`;
  }

  async gql(query, variables) {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: this.authHeader(),
      },
      body: JSON.stringify({ query, ...(variables ? { variables } : {}) }),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      // fall through to the status error below
    }
    if (!res.ok || json?.errors?.length) {
      const detail = json?.errors?.[0]?.message || '';
      const err = new Error(`Linear API ${res.status}${detail ? `: ${detail}` : ''}`);
      err.status = res.status;
      throw err;
    }
    return json.data;
  }

  async viewer() {
    const data = await this.gql('{ viewer { id name email } }');
    return data.viewer;
  }

  static mapIssue(n) {
    if (!n) return null;
    return {
      id: n.id,
      identifier: n.identifier,
      title: n.title,
      url: n.url,
      branchName: n.branchName || '',
      updatedAt: n.updatedAt || null,
      state: {
        name: n.state?.name || '',
        color: n.state?.color || '#8b98ab',
        type: n.state?.type || '',
      },
      project: n.project?.name || '',
      assignee: n.assignee?.name || '',
    };
  }

  /** Open issues assigned to the signed-in user, most recently updated first. */
  async myIssues(limit = 30) {
    const data = await this.gql(
      `query MyIssues($limit: Int!) {
        viewer {
          assignedIssues(
            first: $limit
            orderBy: updatedAt
            filter: { state: { type: { nin: ["completed", "canceled"] } } }
          ) {
            nodes {
              id identifier title url branchName updatedAt
              state { name color type }
              project { name }
            }
          }
        }
      }`,
      { limit }
    );
    return (data.viewer?.assignedIssues?.nodes || []).map(Linear.mapIssue);
  }

  /** Fetch one issue by its human identifier (e.g. "ENG-123"), cached. */
  async issue(identifier, { ttlMs = 120000 } = {}) {
    const key = identifier.toUpperCase();
    const cached = this.issueCache.get(key);
    if (cached && Date.now() - cached.fetchedAt < ttlMs) return cached.issue;
    let issue = null;
    try {
      const data = await this.gql(
        `query Issue($id: String!) {
          issue(id: $id) {
            id identifier title url branchName updatedAt
            state { name color type }
            project { name }
            assignee { name }
          }
        }`,
        { id: key }
      );
      issue = Linear.mapIssue(data.issue);
    } catch {
      issue = null; // unknown identifier or no access — treat as unlinked
    }
    this.issueCache.set(key, { fetchedAt: Date.now(), issue });
    return issue;
  }

  /**
   * Extract a Linear issue reference from a branch name / title / body.
   * Branch names like "malte/eng-123-fix-thing" and titles like
   * "Fix crash (ENG-123)" both resolve to "ENG-123".
   */
  static issueRefFrom(...texts) {
    for (const text of texts) {
      const m = String(text || '').match(ISSUE_REF);
      if (m) return m[1].toUpperCase();
    }
    return null;
  }
}

/* UMD: CommonJS for Node (server, tests), global for the web app */
if (typeof module !== 'undefined' && module.exports) module.exports = Linear;
else (typeof window !== 'undefined' ? window : globalThis).LinearCore = Linear;
