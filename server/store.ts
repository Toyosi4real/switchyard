import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canMove, type Activity, type AppEvent, type LoggedActivity, type Project, type Settings, type Status, type Task, type Train } from '../shared/types.ts';

/**
 * Claims a data folder for this process, or answers null if another one has it. The system lets go of
 * the claim however the process ends, so a crash never leaves a stale one behind.
 */
export function claimFolder(dir: string): { release(): void } | null {
  const db = new DatabaseSync(path.join(dir, 'lock.sqlite'));
  try { db.exec('BEGIN EXCLUSIVE'); } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return null; // SQLITE_BUSY
    throw error;
  }
  return { release: () => db.close() };
}

type Payload = AppEvent extends infer E ? (E extends AppEvent ? Omit<E, 'seq'> : never) : never;

/**
 * Current state and the event log live in one SQLite file and change in one transaction,
 * so an interface that replays events always arrives at the same state as the database.
 */
export class Store {
  readonly #db: DatabaseSync;
  readonly #bus = new EventEmitter().setMaxListeners(0);
  /** Names this database, so a browser can tell when it is following a different one. */
  readonly id: string;

  constructor(file: string) {
    this.#db = new DatabaseSync(file);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (kind, id)) STRICT;
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, type TEXT NOT NULL, body TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS activity_by_task ON events (task_id, seq) WHERE type = 'activity';
      CREATE INDEX IF NOT EXISTS task_by_status ON records (body ->> '$.status') WHERE kind = 'task';
    `);
    const known = this.#one<string>('meta', 'id');
    this.id = known ?? randomUUID();
    if (!known) this.#db.prepare('INSERT INTO records VALUES (?, ?, ?)').run('meta', 'id', JSON.stringify(this.id));
  }

  close(): void { this.#db.close(); }

  #append(event: Payload, record?: { kind: string; id: string; body: unknown }): void {
    this.#db.exec('BEGIN IMMEDIATE');
    let seq: number;
    try {
      if (record) this.#db.prepare('INSERT INTO records VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET body = excluded.body').run(record.kind, record.id, JSON.stringify(record.body));
      const taskId = event.type === 'activity' ? event.activity.taskId : null;
      seq = Number(this.#db.prepare('INSERT INTO events (task_id, type, body) VALUES (?, ?, ?)').run(taskId, event.type, JSON.stringify(event)).lastInsertRowid);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    this.#bus.emit('event', { ...event, seq } as AppEvent);
  }

  #all<T>(kind: string): T[] {
    return this.#db.prepare('SELECT body FROM records WHERE kind = ? ORDER BY rowid').all(kind).map((r) => JSON.parse(r.body as string) as T);
  }
  #one<T>(kind: string, id: string): T | null {
    const row = this.#db.prepare('SELECT body FROM records WHERE kind = ? AND id = ?').get(kind, id);
    return row ? JSON.parse(row.body as string) as T : null;
  }

  projects = (): Project[] => this.#all('project');
  project = (id: string): Project | null => this.#one('project', id);
  tasks = (): Task[] => this.#all('task');
  task = (id: string): Task | null => this.#one('task', id);
  settings = (): Settings => this.#one('settings', 'settings') ?? { maxParallel: 3 };

  saveProject(project: Project): void { this.#append({ type: 'project', project }, { kind: 'project', id: project.id, body: project }); }
  saveSettings(settings: Settings): void { this.#append({ type: 'settings', settings }, { kind: 'settings', id: 'settings', body: settings }); }
  trains = (): Train[] => this.#all('train');
  train = (id: string): Train | null => this.#one('train', id);
  saveTrain(train: Train): void { this.#append({ type: 'train', train }, { kind: 'train', id: train.id, body: train }); }
  addTask(task: Task): void { this.#append({ type: 'task', task }, { kind: 'task', id: task.id, body: task }); }

  /** Forgets a project with its tasks, their history and its trains. Answers the tasks it had. */
  removeProject(id: string): Task[] {
    const tasks = this.tasks().filter((t) => t.projectId === id);
    const trains = this.trains().filter((t) => t.projectId === id);
    const record = this.#db.prepare('DELETE FROM records WHERE kind = ? AND id = ?');
    this.#db.exec('BEGIN IMMEDIATE');
    let seq: number;
    const event = { type: 'removed' as const, projectId: id };
    try {
      record.run('project', id);
      for (const train of trains) record.run('train', train.id);
      for (const task of tasks) {
        record.run('task', task.id);
        this.#db.prepare('DELETE FROM events WHERE task_id = ?').run(task.id);
      }
      seq = Number(this.#db.prepare('INSERT INTO events (task_id, type, body) VALUES (NULL, ?, ?)').run(event.type, JSON.stringify(event)).lastInsertRowid);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    this.#bus.emit('event', { ...event, seq } satisfies AppEvent);
    return tasks;
  }

  /** The only way a task changes. Impossible status changes are a bug, so they throw. */
  update(id: string, patch: Partial<Task>): Task {
    const current = this.task(id);
    if (!current) throw new Error(`Unknown task ${id}`);
    if (patch.status && patch.status !== current.status && !canMove(current.status, patch.status)) {
      throw new Error(`A task cannot go from ${current.status} to ${patch.status}`);
    }
    const task = { ...current, ...patch };
    // Here and not where work is committed, so that no way of changing it can leave an approval of something else behind.
    if (task.approved !== undefined && task.approved !== task.head) delete task.approved;
    this.#append({ type: 'task', task }, { kind: 'task', id, body: task });
    return task;
  }

  log(activity: Omit<Activity, 'at'>): void { this.#append({ type: 'activity', activity: { ...activity, at: Date.now() } }); }

  /** What a task's agent did, oldest first: all of it, or only the last few steps. */
  activity(taskId: string, last = -1): LoggedActivity[] {
    return this.#db.prepare("SELECT seq, body FROM events WHERE task_id = ? AND type = 'activity' ORDER BY seq DESC LIMIT ?").all(taskId, last).reverse()
      .map((r) => ({ ...(JSON.parse(r.body as string) as { activity: Activity }).activity, seq: Number(r.seq) }));
  }

  lastSeq(): number { return Math.max(this.#floor(), Number(this.#db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events').get()!.n)); }

  /** State events up to here were cleared away, so nothing can be replayed from before it. */
  #floor = (): number => this.#one<number>('meta', 'floor') ?? 0;

  /**
   * Every change to a task is logged whole, check output included, only so that an open page can catch
   * up after a dropped connection. Past the last few hundred that is dead weight, and it is most of the
   * file. What agents did is kept for good: that is the history shown on each task.
   */
  compact(keep = 500): void {
    const floor = this.lastSeq() - keep;
    if (floor <= this.#floor()) return;
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare("DELETE FROM events WHERE type != 'activity' AND seq <= ?").run(floor);
      this.#db.prepare('INSERT INTO records VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET body = excluded.body').run('meta', 'floor', JSON.stringify(floor));
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** False when `seq` is not a place in this log, as after the data folder was replaced while a browser stayed open, or is too far back to catch up from. */
  canReplay(seq: number): boolean { return seq >= this.#floor() && seq <= this.lastSeq(); }

  /** Replays everything after `seq`, then follows live events with no gap and no repeats. */
  subscribe(seq: number, listener: (event: AppEvent) => void): () => void {
    for (const row of this.#db.prepare('SELECT seq, body FROM events WHERE seq > ? ORDER BY seq').all(seq)) {
      listener({ ...JSON.parse(row.body as string) as Payload, seq: Number(row.seq) } as AppEvent);
    }
    // SQLite calls are synchronous, so nothing can be appended between the replay and this line.
    this.#bus.on('event', listener);
    return () => this.#bus.off('event', listener);
  }

  /** Found by an index: reading every task ever made, each with the output of its check, just to find the few that wait takes a hundred times longer. */
  withStatus = (...statuses: Status[]): Task[] =>
    this.#db.prepare(`SELECT body FROM records WHERE kind = 'task' AND body ->> '$.status' IN (${statuses.map(() => '?').join()}) ORDER BY rowid`).all(...statuses).map((r) => JSON.parse(r.body as string) as Task);
}
