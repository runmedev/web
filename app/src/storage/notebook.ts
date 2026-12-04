export enum NotebookStoreItemType {
  File = "file",
  Folder = "folder",
}

/** Searchable Drive metadata used to group reports without opening their content. */
export const DRIVE_COLLECTION_PROPERTY = "collection";

export type DriveCollectionMembership = {
  label: string;
  createdTime: string;
};

export interface NotebookStoreItem {
  uri: string;
  name: string;
  type: NotebookStoreItemType;
  children: string[];
  remoteUri?: string;
  mimeType?: string;
  /** A report's membership returned by its upstream folder listing. */
  driveCollection?: DriveCollectionMembership;
  /** Sparse membership indexed by local child URI on a mirrored folder. */
  childCollections?: Record<string, DriveCollectionMembership>;
  parents: string[];
}

/**
 * Result returned by save() when a conflict is detected.
 * Stores that don't support conflict detection return `{ conflicted: false }`.
 */
export interface ConflictResult {
  conflicted: boolean;
  conflictFileName?: string;
}
