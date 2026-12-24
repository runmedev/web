import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { useCompactLayout } from '../lib/compactLayout'

interface CommentsPanelContextValue {
  commentsPanelOpen: boolean
  setCommentsPanelOpen: (open: boolean) => void
  openCommentsPanel: () => void
  toggleCommentsPanel: () => void
}

const STORAGE_KEY = 'runme.commentsPanel.open'

const CommentsPanelContext = createContext<
  CommentsPanelContextValue | undefined
>(undefined)

/** Phone comments cover the document. Never restore that overlay over a
 * navigation target or persist it in place of the desktop gutter preference. */
export function CommentsPanelProvider({
  children,
  navigationOpen = false,
}: {
  children: ReactNode
  navigationOpen?: boolean
}) {
  const compact = useCompactLayout()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [desktopOpen, setDesktopOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') {
      return false
    }
    try {
      return localStorage.getItem(STORAGE_KEY) === 'true'
    } catch {
      return false
    }
  })

  const commentsPanelOpen = compact ? drawerOpen : desktopOpen
  const setCommentsPanelOpen = compact ? setDrawerOpen : setDesktopOpen

  useEffect(() => {
    if (!compact || navigationOpen) setDrawerOpen(false)
  }, [compact, navigationOpen])

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, desktopOpen ? 'true' : 'false')
    } catch {
      // Non-critical preference persistence.
    }
  }, [desktopOpen])

  const openCommentsPanel = useCallback(() => {
    setCommentsPanelOpen(true)
  }, [setCommentsPanelOpen])

  const toggleCommentsPanel = useCallback(() => {
    setCommentsPanelOpen((open) => !open)
  }, [setCommentsPanelOpen])

  const value = useMemo(
    () => ({
      commentsPanelOpen,
      setCommentsPanelOpen,
      openCommentsPanel,
      toggleCommentsPanel,
    }),
    [
      commentsPanelOpen,
      setCommentsPanelOpen,
      openCommentsPanel,
      toggleCommentsPanel,
    ]
  )

  return (
    <CommentsPanelContext.Provider value={value}>
      {children}
    </CommentsPanelContext.Provider>
  )
}

export function useCommentsPanel() {
  const ctx = useContext(CommentsPanelContext)
  if (!ctx) {
    throw new Error(
      'useCommentsPanel must be used within a CommentsPanelProvider'
    )
  }
  return ctx
}
