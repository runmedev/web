import Dexie, { type Table } from "dexie";

import { boundedStorage, boundedTransaction } from "../../lib/boundedStorage";
import { getClaimedSessionId } from "../../lib/tabIdentity";
import { registerReleaseDatabase } from "../../releases/databases";
import {
  CONSOLE_PAGE_SIZE,
  type PersistedConsoleCellRow,
  type PersistedConsoleSessionRow,
} from "./model";

export type LoadedConsoleSession = {
  session: PersistedConsoleSessionRow;
  cells: PersistedConsoleCellRow[];
};

export interface AppConsoleStorageLike {
  createSession(
    now?: string,
    signal?: AbortSignal
  ): Promise<PersistedConsoleSessionRow>;
  loadLatestSession(
    signal?: AbortSignal,
    limit?: number
  ): Promise<LoadedConsoleSession | null>;
  loadOlderCells(
    session: PersistedConsoleSessionRow,
    beforeIndex: number,
    limit: number,
    signal?: AbortSignal
  ): Promise<PersistedConsoleCellRow[]>;
  saveCells(
    rows: PersistedConsoleCellRow[],
    signal?: AbortSignal
  ): Promise<void>;
  touchSession(
    sessionId: string,
    updatedAt?: string,
    signal?: AbortSignal
  ): Promise<void>;
}

class AppConsoleDatabase extends Dexie implements AppConsoleStorageLike {
  sessions!: Table<PersistedConsoleSessionRow, string>;
  cells!: Table<PersistedConsoleCellRow, string>;

  constructor(databaseName = "runme-app-console") {
    super(databaseName);
    registerReleaseDatabase(this);

    this.version(1).stores({
      sessions: "&id, updatedAt, createdAt",
      cells: "&id, sessionId, [sessionId+index], updatedAt",
    });

    this.sessions = this.table("sessions");
    this.cells = this.table("cells");
  }

  async createSession(
    now = new Date().toISOString(),
    signal?: AbortSignal
  ): Promise<PersistedConsoleSessionRow> {
    const session: PersistedConsoleSessionRow = {
      id: `tab:${await boundedStorage("console.session-claim", () => getClaimedSessionId(), signal)}`,
      createdAt: now,
      updatedAt: now,
    };
    await boundedTransaction(
      this,
      "rw",
      ["sessions"],
      "create-session",
      () => this.sessions.put(session).then(() => {}),
      signal
    );
    return session;
  }

  /** Read only the newest page. A background recorder needs just the last
   * cell to keep the draft and allocate the next index. */
  async loadLatestSession(
    signal?: AbortSignal,
    limit = CONSOLE_PAGE_SIZE
  ): Promise<LoadedConsoleSession | null> {
    const id = `tab:${await boundedStorage("console.session-claim", () => getClaimedSessionId(), signal)}`;
    const session = await boundedTransaction(
      this,
      "r",
      ["sessions"],
      "read-session",
      () => this.sessions.get(id),
      signal
    );
    if (session) {
      const cells = await this.loadOlderCells(session, Infinity, limit, signal);
      return { session, cells };
    }

    const legacy = await this.findLegacySession(signal);
    if (!legacy) return null;

    // Copy only the tail under fresh IDs. Keep the legacy rows intact and
    // reference the immutable older prefix for on-demand paging.
    const original = await this.loadOlderCells(legacy, Infinity, limit, signal);
    const migrated: PersistedConsoleSessionRow = {
      ...legacy,
      id,
      legacyPrefix: original.length
        ? { sessionId: legacy.id, beforeIndex: original[0].index }
        : undefined,
    };
    const cells = original.map((cell) => ({
      ...cell,
      id: crypto.randomUUID(),
      sessionId: id,
    }));
    await boundedTransaction(
      this,
      "rw",
      ["sessions", "cells"],
      "migrate-history",
      async () => {
        await this.sessions.put(migrated);
        await this.cells.bulkPut(cells);
      },
      signal
    );
    return { session: migrated, cells };
  }

  /** The pre-tab app used a single global console with a UUID or an
   * app-console-session-<date> ID. Skip all modern sessions via the primary
   * index. In case multiple old sessions exist, keep the latest as before. */
  private async findLegacySession(signal?: AbortSignal) {
    let latest: PersistedConsoleSessionRow | undefined;
    let after = "";
    for (;;) {
      const page = await boundedTransaction(
        this,
        "r",
        ["sessions"],
        "find-legacy-session",
        () =>
          this.sessions
            .where("id")
            .between(after, "tab:", false, false)
            .limit(CONSOLE_PAGE_SIZE)
            .toArray(),
        signal
      );
      for (const row of page) {
        if (!latest || row.updatedAt >= latest.updatedAt) latest = row;
      }
      if (page.length < CONSOLE_PAGE_SIZE) return latest;
      after = page[page.length - 1].id;
    }
  }

  /** Use an exclusive index cursor so concurrent appends cannot shift pages. */
  async loadOlderCells(
    session: PersistedConsoleSessionRow,
    beforeIndex: number,
    limit: number,
    signal?: AbortSignal
  ): Promise<PersistedConsoleCellRow[]> {
    const pageSize = Math.min(limit, CONSOLE_PAGE_SIZE);
    const read = (id: string, end: number, size: number) =>
      this.cells
        .where("[sessionId+index]")
        .between([id, 0], [id, end])
        .reverse()
        .limit(size)
        .toArray();
    return boundedTransaction(
      this,
      "r",
      ["cells"],
      "read-cells",
      async () => {
        const rows = await read(session.id, beforeIndex, pageSize);
        const prefix = session.legacyPrefix;
        if (prefix && rows.length < pageSize) {
          rows.push(
            ...(await read(
              prefix.sessionId,
              Math.min(beforeIndex, prefix.beforeIndex),
              pageSize - rows.length
            ))
          );
        }
        return rows.reverse();
      },
      signal
    );
  }

  async saveCells(
    rows: PersistedConsoleCellRow[],
    signal?: AbortSignal
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    await boundedTransaction(
      this,
      "rw",
      ["cells"],
      "save-cells",
      async () => {
        await this.cells.bulkPut(rows);
      },
      signal
    );
  }

  async touchSession(
    sessionId: string,
    updatedAt = new Date().toISOString(),
    signal?: AbortSignal
  ): Promise<void> {
    await boundedTransaction(
      this,
      "rw",
      ["sessions"],
      "touch-session",
      async () => {
        const existing = await this.sessions.get(sessionId);
        if (!existing) {
          await this.sessions.put({
            id: sessionId,
            createdAt: updatedAt,
            updatedAt,
          });
          return;
        }
        await this.sessions.put({
          ...existing,
          updatedAt,
        });
      },
      signal
    );
  }
}

export const appConsoleStorage: AppConsoleStorageLike =
  new AppConsoleDatabase();
