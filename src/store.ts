import { Store as mppxStore } from "mppx";

type StoreChange<T> =
  | { op: "noop" | "delete"; result: T }
  | { op: "set"; value: unknown; result: T };

/** Atomic read-modify-write must cover every replica that accepts the same payment. */
export type MppReplayStore = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  update<T>(key: string, change: (current: unknown) => StoreChange<T>): Promise<T>;
};

type PostgresRow = Record<string, unknown>;
type PostgresClient = {
  query(text: string, values: unknown[]): Promise<{ rows: PostgresRow[] } | PostgresRow[]>;
};

/** Tempo store constructors for a local process and for replicas sharing a PostgreSQL database. */
export const Store: {
  memory(): MppReplayStore;
  postgres(client: PostgresClient): MppReplayStore;
} = {
  memory: mppxStore.memory,
  postgres: mppxStore.postgres,
};
