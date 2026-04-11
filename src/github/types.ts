export interface GitHubPR {
  number: number;
  title: string;
  state: string;
  body?: string | null;
  isDraft: boolean;
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  headRefName: string;
  baseRefName: string;
  headRepository: { nameWithOwner: string };
  author: { login: string } | null;
  reviews: { totalCount: number };
  commits: {
    nodes: Array<{
      commit: { committedDate: string; oid: string; statusCheckRollup: { state: string } | null };
    }>;
  };
  files: {
    nodes: Array<{
      path: string;
      additions: number;
      deletions: number;
      patch?: string | null;
    }>;
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
}

export interface GitHubRateLimit {
  limit: number;
  remaining: number;
  resetAt: string;
  used: number;
}

export interface GraphQLResponse<T> {
  data: T;
  errors?: Array<{ message: string; type?: string }>;
}

export interface PRsQueryResponse {
  repository: {
    pullRequests: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: GitHubPR[];
    };
  };
  rateLimit: GitHubRateLimit;
}

export interface ReviewCommentNode {
  databaseId: number;
  body: string;
  path: string;
  line: number | null;
  originalLine: number | null;
  diffSide: 'LEFT' | 'RIGHT';
  createdAt: string;
  updatedAt: string;
  author: { login: string } | null;
}

export interface ReviewNode {
  author: { login: string } | null;
  body: string;
  state: string;
  submittedAt: string;
  comments: { nodes: ReviewCommentNode[] };
}

export interface PRReviewCommentsResponse {
  repository: {
    pullRequest: {
      reviews: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: ReviewNode[];
      };
    };
  };
  rateLimit: GitHubRateLimit;
}

export interface CommitNode {
  oid: string;
  abbreviatedOid: string;
  message: string;
  committedDate: string;
  author: {
    user: { login: string } | null;
    name: string;
  };
  associatedPullRequests: {
    nodes: Array<{ headRefName: string }>;
  };
}

export interface RecentCommitsResponse {
  repository: {
    ref: {
      target: {
        history: {
          nodes: CommitNode[];
        };
      };
    } | null;
  };
  rateLimit: GitHubRateLimit;
}

export interface RepoInfoResponse {
  repository: {
    defaultBranchRef: { name: string } | null;
    collaborators: {
      nodes: Array<{ login: string; name: string | null }>;
    } | null;
  };
  rateLimit: GitHubRateLimit;
}
