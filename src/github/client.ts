import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { RateLimiter } from './rate-limiter.js';
import { OPEN_PRS_QUERY, REPO_INFO_QUERY, PR_REVIEW_COMMENTS_QUERY, RECENT_COMMITS_QUERY } from './queries.js';
import type { GitHubPR, PRsQueryResponse, RepoInfoResponse, PRReviewCommentsResponse, ReviewCommentNode, RecentCommitsResponse, CommitNode } from './types.js';

const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql';
const TOKEN_FILE = join(homedir(), '.devsync', '.env');

function loadToken(): string | null {
  if (!existsSync(TOKEN_FILE)) {
    return null;
  }

  const content = readFileSync(TOKEN_FILE, 'utf-8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || !trimmed.includes('=')) continue;

    const eqIdx = trimmed.indexOf('=');
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (key === 'GITHUB_TOKEN' && value.length > 0) {
      return value;
    }
  }

  return null;
}

export class GitHubClient {
  private token: string | null;
  private rateLimiter: RateLimiter;

  get hasToken(): boolean {
    return this.token !== null;
  }

  constructor(private db: Database.Database) {
    this.token = loadToken();
    this.rateLimiter = new RateLimiter(db);
  }

  private async graphql<T>(
    query: string,
    variables: Record<string, unknown>,
    cacheKey?: string,
  ): Promise<T> {
    if (!this.token) {
      throw new Error('No GitHub token configured. GitHub sync is disabled. Run `devsync init` to add a token for team features.');
    }
    await this.rateLimiter.acquire();

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'devsync/0.1.0',
    };

    // Check ETag cache
    if (cacheKey) {
      const cached = this.db
        .prepare(
          'SELECT payload, etag FROM cache_entries WHERE resource_key = ? AND (fetched_at + ttl_seconds) > ?',
        )
        .get(cacheKey, Math.floor(Date.now() / 1000)) as
        | { payload: string; etag: string | null }
        | undefined;

      if (cached?.etag) {
        headers['If-None-Match'] = cached.etag;
      }
    }

    let response: Response;
    try {
      response = await fetch(GITHUB_GRAPHQL_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
      });
    } catch (err) {
      this.rateLimiter.onFailure();
      throw new Error(`GitHub API network error: ${String(err)}`);
    }

    // 304 Not Modified — return cached payload
    if (response.status === 304 && cacheKey) {
      const cached = this.db
        .prepare('SELECT payload FROM cache_entries WHERE resource_key = ?')
        .get(cacheKey) as { payload: string } | undefined;
      if (cached) {
        return JSON.parse(cached.payload) as T;
      }
    }

    if (response.status === 401) {
      throw new Error(
        "GitHub authentication failed. Run 'devsync init' to update your token.",
      );
    }

    if (response.status === 403) {
      const body = await response.text();
      if (body.includes('secondary rate limit')) {
        this.rateLimiter.onFailure(true);
        throw new Error('GitHub secondary rate limit hit. Pausing requests for 2 minutes.');
      }
    }

    if (response.status >= 500) {
      this.rateLimiter.onFailure();
      throw new Error(`GitHub API server error: ${response.status}`);
    }

    const data = (await response.json()) as {
      data?: T;
      errors?: Array<{ message: string }>;
    };

    if (data.errors?.length) {
      throw new Error(
        `GitHub GraphQL error: ${data.errors.map((e) => e.message).join(', ')}`,
      );
    }

    // Update rate limit from headers
    const remainingHeader = response.headers.get('x-ratelimit-remaining');
    const resetHeader = response.headers.get('x-ratelimit-reset');
    if (remainingHeader !== null && resetHeader !== null) {
      this.rateLimiter.onSuccess(parseInt(remainingHeader), parseInt(resetHeader));
    }

    // Store ETag cache
    const etag = response.headers.get('etag');
    if (cacheKey && data.data) {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO cache_entries (resource_key, payload, fetched_at, etag, ttl_seconds) VALUES (?, ?, ?, ?, ?)',
        )
        .run(
          cacheKey,
          JSON.stringify(data.data),
          Math.floor(Date.now() / 1000),
          etag,
          300,
        );
    }

    return data.data as T;
  }

  async fetchOpenPRs(owner: string, repo: string): Promise<GitHubPR[]> {
    const allPRs: GitHubPR[] = [];
    let cursor: string | null = null;

    do {
      const result: PRsQueryResponse = await this.graphql<PRsQueryResponse>(
        OPEN_PRS_QUERY,
        { owner, repo, cursor },
        `prs:${owner}/${repo}:${cursor ?? 'start'}`,
      );
      allPRs.push(...result.repository.pullRequests.nodes);
      const pageInfo: PRsQueryResponse['repository']['pullRequests']['pageInfo'] = result.repository.pullRequests.pageInfo;
      cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    } while (cursor !== null);

    return allPRs;
  }

  async fetchRepoInfo(
    owner: string,
    repo: string,
  ): Promise<{
    defaultBranch: string;
    collaborators: Array<{ login: string; name: string | null }>;
  }> {
    const result = await this.graphql<RepoInfoResponse>(
      REPO_INFO_QUERY,
      { owner, repo },
      `repo-info:${owner}/${repo}`,
    );

    return {
      defaultBranch: result.repository.defaultBranchRef?.name ?? 'main',
      collaborators: result.repository.collaborators?.nodes ?? [],
    };
  }

  async fetchPRReviewComments(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<Array<ReviewCommentNode & { reviewAuthor: string }>> {
    const allComments: Array<ReviewCommentNode & { reviewAuthor: string }> = [];
    let cursor: string | null = null;

    do {
      const result: PRReviewCommentsResponse = await this.graphql<PRReviewCommentsResponse>(
        PR_REVIEW_COMMENTS_QUERY,
        { owner, repo, prNumber, cursor },
        `pr-comments:${owner}/${repo}:${prNumber}:${cursor ?? 'start'}`,
      );
      const reviews: PRReviewCommentsResponse['repository']['pullRequest']['reviews'] = result.repository.pullRequest.reviews;
      for (const review of reviews.nodes) {
        const reviewAuthor = review.author?.login ?? 'unknown';
        for (const comment of review.comments.nodes) {
          allComments.push({
            ...comment,
            author: comment.author ?? { login: reviewAuthor },
            reviewAuthor,
          });
        }
      }
      cursor = reviews.pageInfo.hasNextPage ? reviews.pageInfo.endCursor : null;
    } while (cursor !== null);

    return allComments;
  }

  async fetchRecentCommits(
    owner: string,
    repo: string,
    branch: string,
    sinceDaysAgo = 30,
  ): Promise<CommitNode[]> {
    const since = new Date(Date.now() - sinceDaysAgo * 86400 * 1000).toISOString();
    const result = await this.graphql<RecentCommitsResponse>(
      RECENT_COMMITS_QUERY,
      { owner, repo, since, branch: `refs/heads/${branch}` },
      `commits:${owner}/${repo}:${branch}`,
    );
    return result.repository.ref?.target.history.nodes ?? [];
  }

  getRateLimiterStatus() {
    return this.rateLimiter.getStatus();
  }
}
