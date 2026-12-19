// For promotion-activates-unmarked: the fencing step's move to activating
// names abandoning = 0 (allowed); one that does not is caught.
declare const sql: { exec(query: string, ...bindings: unknown[]): void };

export function goodActivate(id: string, sequences: string) {
  sql.exec(
    `UPDATE promotion SET state = 'activating', sequences = ?
     WHERE state = 'fencing' AND promotion_id = ? AND abandoning = 0`,
    sequences,
    id,
  );
}

export function badActivate(id: string, sequences: string) {
  sql.exec(
    `UPDATE promotion SET state = 'activating', sequences = ?
     WHERE state = 'fencing' AND promotion_id = ?`,
    sequences,
    id,
  );
}
