export const OPEN_PRS_QUERY = `
  query OpenPRs($owner: String!, $repo: String!, $cursor: String) {
    rateLimit {
      limit
      remaining
      resetAt
      used
    }
    repository(owner: $owner, name: $repo) {
      pullRequests(first: 50, states: [OPEN], after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          number
          title
          state
          body
          isDraft
          reviewDecision
          mergeable
          headRefName
          baseRefName
          headRepository {
            nameWithOwner
          }
          author {
            login
          }
          reviews(states: [APPROVED], last: 1) {
            totalCount
          }
          commits(last: 1) {
            nodes {
              commit {
                committedDate
                oid
                statusCheckRollup {
                  state
                }
              }
            }
          }
          files(first: 100) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              path
              additions
              deletions
            }
          }
        }
      }
    }
  }
`;

export const PR_REVIEW_COMMENTS_QUERY = `
  query PRReviewComments($owner: String!, $repo: String!, $prNumber: Int!, $cursor: String) {
    rateLimit { remaining resetAt }
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $prNumber) {
        reviews(first: 50, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            author { login }
            body
            state
            submittedAt
            comments(first: 50) {
              nodes {
                databaseId
                body
                path
                line
                originalLine
                diffSide
                createdAt
                updatedAt
                author { login }
              }
            }
          }
        }
      }
    }
  }
`;

export const RECENT_COMMITS_QUERY = `
  query RecentCommits($owner: String!, $repo: String!, $since: GitTimestamp!, $branch: String!) {
    rateLimit { remaining resetAt }
    repository(owner: $owner, name: $repo) {
      ref(qualifiedName: $branch) {
        target {
          ... on Commit {
            history(first: 100, since: $since) {
              nodes {
                oid
                abbreviatedOid
                message
                committedDate
                author {
                  user { login }
                  name
                }
                associatedPullRequests(first: 1) {
                  nodes { headRefName }
                }
              }
            }
          }
        }
      }
    }
  }
`;

export const REPO_INFO_QUERY = `
  query RepoInfo($owner: String!, $repo: String!) {
    rateLimit { remaining resetAt }
    repository(owner: $owner, name: $repo) {
      defaultBranchRef { name }
      collaborators(first: 30, affiliation: DIRECT) {
        nodes { login name }
      }
    }
  }
`;
