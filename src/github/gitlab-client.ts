import type Database from 'better-sqlite3';

export class GitLabClient {
  constructor(private db: Database.Database, private token: string) {}

  async fetchMergeRequests(projectId: string): Promise<any[]> {
    const res = await fetch(
      `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectId)}/merge_requests?state=opened`,
      { headers: { 'PRIVATE-TOKEN': this.token } }
    );
    return res.json() as Promise<any[]>;
  }

  async fetchMRChanges(projectId: string, mrIid: number): Promise<any> {
    const res = await fetch(
      `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectId)}/merge_requests/${mrIid}/changes`,
      { headers: { 'PRIVATE-TOKEN': this.token } }
    );
    return res.json();
  }
}
