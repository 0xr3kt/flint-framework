import { getDb } from '../db/index.js';
import { detectConflicts, upsertConflictAlert, clearStaleConflicts } from '../db/queries/conflicts.js';
import type { ConflictDetectionResult } from '../types.js';

/**
 * Runs conflict detection for a repo and persists results.
 * Called after every sync cycle.
 */
export async function runConflictDetection(repo: string): Promise<{
  detected: number;
  newAlerts: number;
}> {
  const db = getDb();

  clearStaleConflicts(db, repo);

  const results: ConflictDetectionResult[] = detectConflicts(db, repo);
  let newAlerts = 0;

  const now = Math.floor(Date.now() / 1000);

  for (const result of results) {
    const id = upsertConflictAlert(db, {
      repo,
      branch_a: result.branch_a,
      branch_b: result.branch_b,
      pr_number_a: result.pr_number_a,
      pr_number_b: result.pr_number_b,
      author_a: result.author_a,
      author_b: result.author_b,
      shared_files: result.shared_files,
      severity: result.severity,
      reasons: result.reasons,
      detected_at: now,
      acknowledged_at: null,
    });

    // upsertConflictAlert returns existing id if already exists, new id if new
    // We consider it "new" if it was just inserted (detected_at == now within the same second)
    const existing = db
      .prepare('SELECT detected_at FROM conflict_alerts WHERE id = ?')
      .get(id) as { detected_at: number } | undefined;

    if (existing && existing.detected_at === now) {
      newAlerts++;
      console.log(
        `[conflicts] NEW ${result.severity.toUpperCase()}: ${result.author_a} ↔ ${result.author_b} on ${result.shared_files.join(', ')}`,
      );
    }
  }

  if (results.length > 0) {
    console.log(`[conflicts] ${results.length} active conflicts for ${repo}, ${newAlerts} new`);
  }

  return { detected: results.length, newAlerts };
}
