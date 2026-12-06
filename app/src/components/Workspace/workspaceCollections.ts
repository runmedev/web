import {
  type CollectionSelector,
  collectionSelector,
  compareCollectionEditions,
  isCollectionReport,
} from '../../lib/driveCollections'
import { isDriveItemUri, parseDriveItem } from '../../storage/drive'
import {
  type DriveCollectionMembership,
  NotebookStoreItemType,
} from '../../storage/notebook'

export type TreeNodeType = NotebookStoreItemType | 'placeholder' | 'collection'

export type TreeNode = {
  uri: string
  name: string
  type: TreeNodeType
  remoteUri?: string
  parentUri?: string
  mimeType?: string
  children?: TreeNode[]
  childCollections?: Record<string, DriveCollectionMembership>
  collection?: CollectionSelector
}

/** Filter the view before grouping so a collection only shows visible files. */
export function projectWorkspaceCollections(
  nodes: TreeNode[],
  showOnlyRunmeFiles: boolean
): TreeNode[] {
  const visible = showOnlyRunmeFiles
    ? nodes.filter((node) => node.type !== NotebookStoreItemType.File || /\.runme$/i.test(node.name))
    : nodes
  return visible.map((folder) => {
    if (!folder.children?.length) return folder
    const children = projectWorkspaceCollections(folder.children, showOnlyRunmeFiles)
    if (
      !folder.childCollections ||
      !folder.remoteUri ||
      !isDriveItemUri(folder.remoteUri)
    ) {
      return { ...folder, children }
    }

    const { id, resourceKey } = parseDriveItem(folder.remoteUri)
    const groups = new Map<
      string,
      {
        node: TreeNode
        editions: Array<{ child: TreeNode; id: string; createdTime: string }>
      }
    >()
    const grouped: TreeNode[] = []
    for (const child of children) {
      const membership = folder.childCollections[child.uri]
      const selector =
        membership && collectionSelector(id, membership.label, resourceKey)
      if (
        child.type !== NotebookStoreItemType.File ||
        !selector ||
        !child.remoteUri ||
        !isDriveItemUri(child.remoteUri) ||
        !isCollectionReport(child.name, child.mimeType)
      ) {
        grouped.push(child)
        continue
      }

      let group = groups.get(selector.label)
      if (!group) {
        const node: TreeNode = {
          uri: `collection://${id}/${encodeURIComponent(selector.label)}`,
          name: selector.label,
          type: 'collection',
          collection: selector,
        }
        group = { node, editions: [] }
        groups.set(selector.label, group)
        grouped.push(node)
      }
      group.editions.push({
        child,
        id: parseDriveItem(child.remoteUri).id,
        createdTime: membership.createdTime,
      })
    }
    for (const { node, editions } of groups.values()) {
      node.children = editions
        .sort(compareCollectionEditions)
        .map(({ child }) => child)
    }
    return { ...folder, children: grouped }
  })
}
