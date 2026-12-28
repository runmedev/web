// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NotebookStoreItemType } from "../storage/notebook";
import {
  type DriveLinkNavigation,
  isDriveAuthError,
  isDriveMissingOrAccessDeniedError,
} from "./driveLinkCoordinator";

const STORAGE_KEY = "runme/drive-link-intents";

function createPreflight(ownerEmail = "owner@acme.example") {
  const remoteUri = "https://drive.google.com/file/d/file123/view";
  return {
    item: {
      uri: remoteUri,
      name: "design.ipynb",
      mimeType: "application/x-ipynb+json",
    },
    parents: [
      {
        uri: "https://drive.google.com/drive/folders/parent123",
        name: "Shared Notebooks",
        type: NotebookStoreItemType.Folder,
      },
    ],
    preflight: {
      fromGoogleDriveApi: true,
      fileId: "file123",
      uri: remoteUri,
      name: "design.ipynb",
      mimeType: "application/x-ipynb+json",
      parents: [],
      owners: [
        {
          emailAddress: ownerEmail,
          permissionId: `owner-${ownerEmail}`,
        },
      ],
      canDownload: true,
      version: "7",
      headRevisionId: "revision-1",
      md5Checksum: "checksum-1",
    },
  };
}

function createCoordinatorDeps(ownerEmail = "owner@acme.example") {
  const navigate = vi.fn();
  return {
    navigate,
    ensureAccessToken: vi.fn(async () => "token"),
    getEffectivePrincipal: vi.fn(() => "viewer@acme.example"),
    fetchPreflight: vi.fn(async () => createPreflight(ownerEmail)),
    updateFolder: vi.fn(async () => "local://folder/parent123"),
    importFile: vi.fn(async () => "local://file/file123"),
    addWorkspaceItem: vi.fn(),
    removeWorkspaceItem: vi.fn(),
    getWorkspaceItems: vi.fn(() => [] as string[]),
    openNotebook: vi.fn(async (
      uri: string,
      getNavigation: () => DriveLinkNavigation | undefined,
    ) => {
      const { focus, pageId, cellRefId } = getNavigation() ?? {};
      navigate(uri, { focus, pageId, cellRefId });
    }),
  };
}

function createStoredIntent(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "drive-intent-test",
    remoteUri: "https://drive.google.com/file/d/file123/view",
    action: "open_shared_file",
    source: "url",
    focus: true,
    status: "pending",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    retryCount: 0,
    ...overrides,
  };
}

describe("isDriveAuthError", () => {
  it("treats popup blocked auth failures as auth errors", () => {
    expect(
      isDriveAuthError(
        new Error("Popup blocked while requesting Google OAuth token"),
      ),
    ).toBe(true);
  });

  it("does not treat generic Drive API failures as auth errors", () => {
    expect(
      isDriveAuthError(
        new Error("Drive request failed (404 Not Found): file missing"),
      ),
    ).toBe(false);
  });

  it("treats explicit authorization-required failures as auth errors", () => {
    expect(
      isDriveAuthError(new Error("Google Drive authorization is required.")),
    ).toBe(true);
  });
});

describe("isDriveMissingOrAccessDeniedError", () => {
  it("treats 404 drive API failures as terminal", () => {
    expect(
      isDriveMissingOrAccessDeniedError(
        new Error("Drive request failed (404 Not Found): file missing"),
      ),
    ).toBe(true);
  });

  it("treats 403 drive API failures as terminal", () => {
    expect(
      isDriveMissingOrAccessDeniedError(
        new Error(
          "Drive request failed (403 Forbidden): insufficientFilePermissions",
        ),
      ),
    ).toBe(true);
  });

  it("does not treat auth redirect handoff as terminal", () => {
    expect(
      isDriveMissingOrAccessDeniedError(
        new Error("Redirecting to Google OAuth for Drive authorization."),
      ),
    ).toBe(false);
  });
});

describe("driveLinkCoordinator intent storage", () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("does not restore legacy localStorage intents and clears them", async () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([createStoredIntent()]),
    );

    const { driveLinkCoordinator } = await import("./driveLinkCoordinator");

    expect(driveLinkCoordinator.getSnapshot().intents).toEqual([]);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("restores pending intents from sessionStorage for the current tab", async () => {
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([createStoredIntent({ status: "processing" })]),
    );

    const { driveLinkCoordinator } = await import("./driveLinkCoordinator");

    expect(driveLinkCoordinator.getSnapshot().intents).toEqual([
      expect.objectContaining({
        id: "drive-intent-test",
        remoteUri: "https://drive.google.com/file/d/file123/view",
        status: "pending",
      }),
    ]);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("persists auth-blocked intents in sessionStorage only", async () => {
    const remoteUri = "https://drive.google.com/file/d/file123/view";
    const { driveLinkCoordinator } = await import("./driveLinkCoordinator");

    driveLinkCoordinator.configure({
      ensureAccessToken: vi.fn(async () => {
        throw new Error("Google Drive authorization is required.");
      }),
      getEffectivePrincipal: vi.fn(() => null),
      fetchPreflight: vi.fn(),
      updateFolder: vi.fn(),
      importFile: vi.fn(),
      addWorkspaceItem: vi.fn(),
      removeWorkspaceItem: vi.fn(),
      getWorkspaceItems: vi.fn(() => []),
      openNotebook: vi.fn(),
    });

    await driveLinkCoordinator.enqueue(remoteUri, "manual");

    const stored = JSON.parse(
      window.sessionStorage.getItem(STORAGE_KEY) ?? "[]",
    );
    expect(stored).toEqual([
      expect.objectContaining({
        remoteUri,
        action: "open_shared_file",
        status: "waiting_for_auth",
        retryCount: 1,
      }),
    ]);
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("automatically opens a notebook owned by the same Workspace domain", async () => {
    const remoteUri = "https://drive.google.com/file/d/file123/view";
    const { driveLinkCoordinator } = await import("./driveLinkCoordinator");
    const deps = createCoordinatorDeps();
    driveLinkCoordinator.configure(deps);

    await driveLinkCoordinator.enqueue(remoteUri, "manual");

    expect(deps.fetchPreflight).toHaveBeenCalledWith(remoteUri);
    expect(deps.importFile).toHaveBeenCalledWith(
      remoteUri,
      "design.ipynb",
      expect.objectContaining({
        expected: {
          checksum: "checksum-1",
          revisionId: "revision-1",
          version: "7",
        },
      }),
    );
    expect(deps.navigate).toHaveBeenCalledWith("local://file/file123", {
      focus: true,
    });
    expect(driveLinkCoordinator.getSnapshot().intents).toEqual([]);

    const { loadSharedNotebookTrustRecords } = await import(
      "./sharedNotebookTrust"
    );
    expect(loadSharedNotebookTrustRecords()).toEqual([
      expect.objectContaining({
        fileId: "file123",
        effectivePrincipal: "viewer@acme.example",
        basis: "same_domain",
      }),
    ]);
  });

  it("imports a Drive notebook in the background when focus is disabled", async () => {
    const remoteUri = "https://drive.google.com/file/d/file123/view";
    const { driveLinkCoordinator } = await import("./driveLinkCoordinator");
    const deps = createCoordinatorDeps();
    driveLinkCoordinator.configure(deps);

    await driveLinkCoordinator.enqueue(remoteUri, "manual", { focus: false });

    expect(deps.navigate).toHaveBeenCalledWith("local://file/file123", {
      focus: false,
    });
  });

  it("does not download an external notebook before review", async () => {
    const remoteUri = "https://drive.google.com/file/d/file123/view";
    const { driveLinkCoordinator } = await import("./driveLinkCoordinator");
    const deps = createCoordinatorDeps("attacker@external.example");
    driveLinkCoordinator.configure(deps);

    await driveLinkCoordinator.enqueue(remoteUri, "manual");

    expect(deps.importFile).not.toHaveBeenCalled();
    expect(deps.openNotebook).not.toHaveBeenCalled();
    expect(driveLinkCoordinator.getSnapshot().intents).toEqual([
      expect.objectContaining({
        remoteUri,
        status: "awaiting_review",
        preflight: expect.objectContaining({ name: "design.ipynb" }),
        trustDecision: expect.objectContaining({ trusted: false }),
      }),
    ]);
  });

  it("returns the actual review reason and opens after an explicit drive grant", async () => {
    const { driveLinkCoordinator: c } = await import("./driveLinkCoordinator");
    const { saveProfileTrustedSharedDriveIds } = await import(
      "./sharedNotebookTrust"
    );
    const { appLogger } = await import("./logging/runtime");
    const log = vi.spyOn(appLogger, "warn");
    const deps = createCoordinatorDeps("outside@partner.example");
    const data = createPreflight("outside@partner.example");
    const shared = {
      ...data,
      preflight: { ...data.preflight, driveId: "drive-A" },
    };
    deps.fetchPreflight.mockResolvedValue(shared);
    c.configure(deps);
    const result = await c.openWithStatus(data.item.uri);
    expect(result).toMatchObject({
      status: "awaiting_review",
      stage: "trust",
      code: "DRIVE_LINK_SHARED_DRIVE_REVIEW",
      driveId: "drive-A",
    });
    expect(log).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        attrs: expect.objectContaining({
          intentId: result.intentId,
          code: result.code,
        }),
      }),
    );
    expect(await c.openWithStatus(data.item.uri)).toEqual(result);
    expect(deps.importFile).not.toHaveBeenCalled();
    saveProfileTrustedSharedDriveIds(["drive-A"]);
    await c.recheckTrust();
    expect(deps.fetchPreflight).toHaveBeenCalledTimes(2);
    expect(deps.importFile).toHaveBeenCalledTimes(1);
    expect(c.getDiagnosticForFile("file123")).toMatchObject({
      intentId: result.intentId,
      status: "opened",
      localUri: "local://file/file123",
    });
  });
  it.each([401, 403, 404, 503])(
    "reports Drive HTTP %i without disclosing the URL or error body",
    async (status) => {
      const { driveLinkCoordinator: c } = await import(
        "./driveLinkCoordinator"
      );
      const deps = createCoordinatorDeps();
      deps.fetchPreflight.mockRejectedValue(
        Object.assign(new Error("sensitive response body"), { status }),
      );
      c.configure(deps);
      const result = await c.openWithStatus(
        "https://drive.google.com/file/d/file123/view?resourcekey=sensitive-resource",
      );
      expect(result).toMatchObject({
        fileId: "file123",
        httpStatus: status,
        stage: "metadata",
        code:
          status === 401
            ? "DRIVE_LINK_AUTH_REQUIRED"
            : status === 503
              ? "DRIVE_LINK_FAILED"
              : "DRIVE_LINK_NOT_FOUND_OR_DENIED",
      });
      expect(c.getDiagnosticForFile("file123")).toEqual(result);
      expect(c.getDiagnosticForFile("unrelated")).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain("sensitive");
      expect(deps.importFile).not.toHaveBeenCalled();
    },
  );

  it.each(["NO_VERSION", "DOWNLOAD_DENIED"] as const)(
    "an allowlisted drive still enforces %s",
    async (reason) => {
      const { driveLinkCoordinator: c } = await import(
        "./driveLinkCoordinator"
      );
      const { saveProfileTrustedSharedDriveIds } = await import(
        "./sharedNotebookTrust"
      );
      saveProfileTrustedSharedDriveIds(["drive-A"]);
      const deps = createCoordinatorDeps("external@partner.example");
      const data = createPreflight();
      const file = {
        ...data.preflight,
        driveId: "drive-A",
        owners: [],
        ...(reason === "NO_VERSION"
          ? { version: "", md5Checksum: "", headRevisionId: "" }
          : { canDownload: false }),
      };
      deps.fetchPreflight.mockResolvedValue({ ...data, preflight: file });
      c.configure(deps);
      expect(await c.openWithStatus(data.item.uri)).toMatchObject({
        status: "failed",
        code: `DRIVE_LINK_${reason}`,
      });
      expect(deps.importFile).not.toHaveBeenCalled();
    },
  );
  it("does not misdiagnose a quota-related 403 as a missing file", async () => {
    const { driveLinkCoordinator: c } = await import("./driveLinkCoordinator");
    const deps = createCoordinatorDeps();
    deps.fetchPreflight.mockRejectedValue(
      Object.assign(new Error("rateLimitExceeded"), { status: 403 }),
    );
    c.configure(deps);
    expect(await c.openWithStatus(createPreflight().item.uri)).toMatchObject({
      status: "failed",
      httpStatus: 403,
      code: "DRIVE_LINK_RATE_LIMITED",
    });
  });

  it("resolves a second link that arrives while opening the local mirror", async () => {
    const remoteUri = "https://drive.google.com/file/d/file123/view";
    const { driveLinkCoordinator } = await import("./driveLinkCoordinator");
    const deps = createCoordinatorDeps();
    let destination: DriveLinkNavigation | undefined;
    driveLinkCoordinator.configure({
      ...deps,
      openNotebook: async (_, getNavigation) => {
        await driveLinkCoordinator.enqueue(remoteUri, "manual", {
          cellRefId: "new",
        });
        destination = getNavigation();
      },
    });
    await driveLinkCoordinator.enqueue(remoteUri, "manual", {
      pageId: "notes",
      cellRefId: "old",
    });
    expect(destination).toMatchObject({
      focus: true,
      pageId: undefined,
      cellRefId: "new",
    });
    expect(deps.importFile).toHaveBeenCalledTimes(1);
  });

  it("uses the latest destination when a bare open supersedes a link during review", async () => {
    const remoteUri = "https://drive.google.com/file/d/file123/view";
    const { driveLinkCoordinator } = await import("./driveLinkCoordinator");
    const deps = createCoordinatorDeps("partner@external.example");
    driveLinkCoordinator.configure(deps);

    await driveLinkCoordinator.enqueue(remoteUri, "manual", {
      pageId: "notes",
      cellRefId: "row-2",
    });
    const [intent] = driveLinkCoordinator.getSnapshot().intents;
    expect(intent.status).toBe("awaiting_review");
    await driveLinkCoordinator.enqueue(remoteUri, "manual");
    await driveLinkCoordinator.trustAndOpen(intent.id);

    expect(deps.openNotebook).toHaveBeenCalledTimes(1);
    expect(deps.navigate).toHaveBeenCalledWith("local://file/file123", {
      focus: true,
      pageId: undefined,
      cellRefId: undefined,
    });
  });

  it("persists explicit document trust before opening a reviewed notebook", async () => {
    const remoteUri = "https://drive.google.com/file/d/file123/view";
    const { driveLinkCoordinator } = await import("./driveLinkCoordinator");
    const deps = createCoordinatorDeps("partner@external.example");
    driveLinkCoordinator.configure(deps);

    await driveLinkCoordinator.enqueue(remoteUri, "manual", {
      pageId: "review",
      cellRefId: "row-2",
    });
    const intent = driveLinkCoordinator.getSnapshot().intents[0];
    expect(intent?.status).toBe("awaiting_review");

    await driveLinkCoordinator.trustAndOpen(intent.id);

    expect(deps.importFile).toHaveBeenCalledTimes(1);
    expect(deps.navigate).toHaveBeenCalledWith("local://file/file123", {
      focus: true,
      pageId: "review",
      cellRefId: "row-2",
    });
    expect(driveLinkCoordinator.getSnapshot().intents).toEqual([]);
    const { loadSharedNotebookTrustRecords } = await import(
      "./sharedNotebookTrust"
    );
    expect(loadSharedNotebookTrustRecords()).toEqual([
      expect.objectContaining({
        fileId: "file123",
        basis: "explicit_document",
      }),
    ]);
  });

  it("re-evaluates a metadata-only review when authorization identifies the principal", async () => {
    const remoteUri = "https://drive.google.com/file/d/file123/view";
    const { driveLinkCoordinator } = await import("./driveLinkCoordinator");
    let principal: string | null = null;
    const deps = {
      ...createCoordinatorDeps(),
      getEffectivePrincipal: vi.fn(() => principal),
    };
    driveLinkCoordinator.configure(deps);

    await driveLinkCoordinator.enqueue(remoteUri, "manual");
    expect(driveLinkCoordinator.getSnapshot().intents[0]?.status).toBe(
      "awaiting_review",
    );
    expect(deps.importFile).not.toHaveBeenCalled();

    principal = "viewer@acme.example";
    driveLinkCoordinator.configure(deps);
    await driveLinkCoordinator.processPending();

    expect(deps.importFile).toHaveBeenCalledTimes(1);
    expect(deps.openNotebook).toHaveBeenCalledTimes(1);
    expect(driveLinkCoordinator.getSnapshot().intents).toEqual([]);
  });
});

describe("deployment trust on shared links", () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it.each(["folder", "domain"])(
    "opens a new page using the %s rule without a lasting approval",
    async (source) => {
      const { driveLinkCoordinator: c } = await import(
        "./driveLinkCoordinator"
      );
      const { loadDeploymentNotebookTrust, setDeploymentTrustEnabled } =
        await import("./deploymentNotebookTrust");
      const { loadSharedNotebookTrustRecords } = await import(
        "./sharedNotebookTrust"
      );
      loadDeploymentNotebookTrust({
        folderIds: ["reports"],
        ownerDomains: ["team.example"],
      });
      const deps = createCoordinatorDeps("owner@team.example");
      const data = createPreflight("owner@team.example");
      if (source === "folder") {
        const shared = {
          ...data,
          preflight: {
            ...data.preflight,
            owners: [],
            driveId: "team-drive",
            ancestorFolderIds: ["nested", "reports"],
          },
        };
        deps.fetchPreflight.mockResolvedValue(shared);
      }
      c.configure(deps);
      setDeploymentTrustEnabled(false);
      await c.enqueue(data.item.uri, "url", { pageId: "health" });
      expect(c.getSnapshot().intents[0]?.status).toBe("awaiting_review");
      expect(deps.importFile).not.toHaveBeenCalled();
      setDeploymentTrustEnabled(true);
      await c.recheckTrust();
      expect(deps.fetchPreflight).toHaveBeenCalledTimes(2);
      expect(deps.importFile).toHaveBeenCalledWith(
        data.item.uri,
        data.item.name,
        expect.objectContaining({
          expected: {
            checksum: "checksum-1",
            revisionId: "revision-1",
            version: "7",
          },
        }),
      );
      expect(deps.navigate).toHaveBeenCalledWith("local://file/file123", {
        focus: true,
        pageId: "health",
      });
      expect(loadSharedNotebookTrustRecords()).toEqual([]);
    },
  );
});
