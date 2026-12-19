import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  discardMarkdownTabDraft,
  hasActiveDocumentEditDraft,
  loadOrphanedWorkspaceMarkdownDrafts,
  markdownTabDraftKey,
  type DocumentEditDraft,
  type MarkdownDraftIndexEntry,
  type PersistedMarkdownDraft
} from '../../drafts/document-edit-draft-rows'
import { loadWorkspaceMarkdownDraftIndex } from '../../drafts/markdown-draft-index'
import { useWorkspaceExecutionHost } from '../../navigation/workspace-execution-host'
import { mobileSessionTabsEqual } from '../../terminal/session/inventory/mobile-terminal-records'
import type { MobileSessionTab } from '../../session/tabs/mobile-session-tabs'
import {
  mergeDiscoveredOrphanedDrafts,
  orphanedMarkdownDraftTabs,
  persistedDraftsEqual,
  removeOrphanedTabFromScope,
  type OrphanedMarkdownDraftsScope
} from './orphaned-markdown-draft-tabs'

export type { OrphanedMarkdownDraftsScope }

const RETRY_DELAYS_MS = [1_000, 3_000, 10_000] as const

/** Discovers, tracks, and discards orphaned Markdown draft tabs across live renames and app restarts. */
export function useOrphanedMarkdownDrafts(scope: OrphanedMarkdownDraftsScope) {
  const { hostId, worktreeId } = scope
  const executionHost = useWorkspaceExecutionHost()
  const draftScope = useMemo(
    () => ({ hostId, executionHost, worktreeId }),
    [executionHost, hostId, worktreeId]
  )
  const scopeRef = useRef(scope)
  useLayoutEffect(() => {
    scopeRef.current = scope
  })

  const orphanedIdsRef = useRef<ReadonlySet<string>>(new Set())
  const [orphanedMarkdownTabIds, setOrphanedIds] = useState<ReadonlySet<string>>(() => new Set())
  const persistedRef = useRef<readonly PersistedMarkdownDraft[]>([])
  const [persistedOrphanedDrafts, setPersisted] = useState<readonly PersistedMarkdownDraft[]>([])
  const indexedRef = useRef<readonly MarkdownDraftIndexEntry[] | null>(null)
  const loadingIdsRef = useRef(new Set<string>())
  const retryBlockedIdsRef = useRef(new Set<string>())
  const discardedIdsRef = useRef(new Set<string>())
  const scopeStartRevisionRef = useRef(0)
  const genRef = useRef(0)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const syncPersisted = useCallback((next: readonly PersistedMarkdownDraft[]) => {
    if (!persistedDraftsEqual(persistedRef.current, next)) {
      persistedRef.current = next
      setPersisted(next)
    }
  }, [])

  const clearRetryTimer = () => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
  }

  const scheduleRetry = useCallback((gen: number, attempt: number, run: () => void) => {
    const delay = RETRY_DELAYS_MS[attempt]
    if (delay === undefined) {
      return
    }
    clearRetryTimer()
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null
      if (genRef.current === gen) {
        run()
      }
    }, delay)
  }, [])

  const syncOrphanedIds = useCallback((nextIds: ReadonlySet<string>) => {
    const prev = orphanedIdsRef.current
    if (prev.size === nextIds.size && [...prev].every((id) => nextIds.has(id))) {
      return
    }
    orphanedIdsRef.current = nextIds
    setOrphanedIds(nextIds)
  }, [])

  const computeOrphanedTabs = useCallback(
    (
      baseTabs: readonly MobileSessionTab[],
      currentTabs: readonly MobileSessionTab[],
      persisted: readonly PersistedMarkdownDraft[]
    ) => {
      const s = scopeRef.current
      const tabs = orphanedMarkdownDraftTabs(
        baseTabs,
        currentTabs,
        s.markdownDocsRef.current,
        s.activeSessionTabIdRef.current,
        {
          hasActiveDraft: (id) => hasActiveDocumentEditDraft(markdownTabDraftKey(draftScope, id)),
          persistedDrafts: persisted
        }
      )
      syncOrphanedIds(new Set(tabs.map((tab) => tab.id)))
      return tabs
    },
    [draftScope, syncOrphanedIds]
  )

  const applyLoaded = useCallback(
    (
      loaded: readonly PersistedMarkdownDraft[],
      checkedMissing: readonly MarkdownDraftIndexEntry[]
    ) => {
      const s = scopeRef.current
      const liveTabs = s.sessionTabsRef.current
      const baseTabs = liveTabs.filter((t) => !orphanedIdsRef.current.has(t.id))
      const filtered = mergeDiscoveredOrphanedDrafts({
        existing: persistedRef.current,
        loaded,
        checkedTabIds: new Set(checkedMissing.map((e) => e.tabId)),
        presentTabIds: new Set(baseTabs.map((t) => t.id)),
        discardedTabIds: discardedIdsRef.current
      })
      if (indexedRef.current && checkedMissing.length > 0) {
        const foundIds = new Set(loaded.map((d) => d.tabId))
        const empty = new Set(checkedMissing.map((e) => e.tabId).filter((id) => !foundIds.has(id)))
        if (empty.size > 0) {
          indexedRef.current = indexedRef.current.filter((e) => !empty.has(e.tabId))
        }
      }
      syncPersisted(filtered)
      if (s.appliedSessionTabsRevisionRef.current <= scopeStartRevisionRef.current) {
        return
      }
      // Patch only the orphan tabs onto the live list so phone-side closes and disconnect revokes stay intact.
      const orphanedTabs = computeOrphanedTabs(baseTabs, liveTabs, filtered)
      const nextTabs = orphanedTabs.length > 0 ? [...orphanedTabs, ...baseTabs] : baseTabs
      if (!mobileSessionTabsEqual(liveTabs, nextTabs)) {
        s.sessionTabsRef.current = nextTabs
        s.setSessionTabs(nextTabs)
      }
      // Auto-select only when orphans are the sole tabs on an otherwise empty post-snapshot strip.
      if (
        s.activeSessionTabIdRef.current === null &&
        baseTabs.length === 0 &&
        orphanedTabs.length > 0
      ) {
        const first = orphanedTabs[0]
        s.selectedSessionTabIdRef.current = first.id
        s.activeSessionTabTypeRef.current = first.type
        s.activeSessionTabIdRef.current = first.id
        s.setActiveSessionTabId(first.id)
      }
    },
    [computeOrphanedTabs, syncPersisted]
  )

  const loadMissingEntries = useCallback(
    (
      entries: readonly MarkdownDraftIndexEntry[],
      gen: number,
      attempt = 0,
      knownOpenIds?: readonly string[]
    ) => {
      const openIds =
        knownOpenIds ??
        scopeRef.current.sessionTabsRef.current
          .filter((t) => !orphanedIdsRef.current.has(t.id) && t.type === 'markdown')
          .map((t) => t.id)
      const openSet = new Set(openIds)
      const missing = entries.filter(
        (e) => !openSet.has(e.tabId) && !discardedIdsRef.current.has(e.tabId)
      )
      if (missing.length === 0) {
        applyLoaded([], [])
        return
      }
      missing.forEach((e) => loadingIdsRef.current.add(e.tabId))
      void loadOrphanedWorkspaceMarkdownDrafts(draftScope, openIds, missing)
        .catch(() => undefined)
        .then((loaded) => {
          if (genRef.current !== gen) {
            return
          }
          missing.forEach((e) => loadingIdsRef.current.delete(e.tabId))
          if (loaded !== undefined) {
            missing.forEach((e) => retryBlockedIdsRef.current.delete(e.tabId))
            applyLoaded(loaded, missing)
          } else {
            missing.forEach((e) => retryBlockedIdsRef.current.add(e.tabId))
            const toRetry =
              indexedRef.current?.filter((e) => retryBlockedIdsRef.current.has(e.tabId)) ?? entries
            if (RETRY_DELAYS_MS[attempt] === undefined) {
              toRetry.forEach((e) => retryBlockedIdsRef.current.delete(e.tabId))
            } else {
              scheduleRetry(gen, attempt, () => loadMissingEntries(toRetry, gen, attempt + 1))
            }
          }
        })
    },
    [applyLoaded, draftScope, scheduleRetry]
  )

  useLayoutEffect(() => {
    scopeStartRevisionRef.current = scopeRef.current.appliedSessionTabsRevisionRef.current
  }, [draftScope])

  useEffect(() => {
    const gen = ++genRef.current
    indexedRef.current = null
    loadingIdsRef.current.clear()
    retryBlockedIdsRef.current.clear()
    discardedIdsRef.current.clear()
    syncPersisted([])
    syncOrphanedIds(new Set())
    clearRetryTimer()
    const discover = (attempt: number) => {
      void loadWorkspaceMarkdownDraftIndex(draftScope)
        .catch(() => undefined)
        .then((entries) => {
          if (genRef.current !== gen) {
            return
          }
          if (entries === undefined) {
            scheduleRetry(gen, attempt, () => discover(attempt + 1))
            return
          }
          indexedRef.current = entries
          if (entries.length > 0) {
            loadMissingEntries(entries, gen, 0)
          }
        })
    }
    discover(0)
    return () => {
      genRef.current += 1
      clearRetryTimer()
    }
  }, [draftScope, loadMissingEntries, scheduleRetry, syncOrphanedIds, syncPersisted])

  const mergeOrphanedMarkdownTabs = useCallback(
    (hostTabs: readonly MobileSessionTab[], currentTabs: readonly MobileSessionTab[]) => {
      const present = new Set(hostTabs.map((t) => t.id))
      present.forEach((id) => {
        discardedIdsRef.current.delete(id)
        retryBlockedIdsRef.current.delete(id)
      })
      const remaining = persistedRef.current.filter((d) => !present.has(d.tabId))
      syncPersisted(remaining)
      const indexed = indexedRef.current
      if (indexed && indexed.length > 0) {
        const persistedIds = new Set(remaining.map((d) => d.tabId))
        const newlyMissing = indexed.filter(
          (e) =>
            !present.has(e.tabId) &&
            !persistedIds.has(e.tabId) &&
            !discardedIdsRef.current.has(e.tabId) &&
            !retryBlockedIdsRef.current.has(e.tabId) &&
            !loadingIdsRef.current.has(e.tabId)
        )
        if (newlyMissing.length > 0) {
          const openMarkdownIds = hostTabs.filter((t) => t.type === 'markdown').map((t) => t.id)
          loadMissingEntries(newlyMissing, genRef.current, 0, openMarkdownIds)
        }
      }
      return computeOrphanedTabs(hostTabs, currentTabs, remaining)
    },
    [computeOrphanedTabs, loadMissingEntries, syncPersisted]
  )

  const forgetIndexedMarkdownDraft = useCallback((tabId: string) => {
    if (indexedRef.current) {
      indexedRef.current = indexedRef.current.filter((e) => e.tabId !== tabId)
    }
  }, [])

  const discardOrphanedMarkdownDraft = useCallback(
    async (
      tabId: string,
      expected?: Pick<DocumentEditDraft, 'content' | 'baseHash' | 'savedAt'>
    ): Promise<boolean> => {
      const gen = genRef.current
      if (!(await discardMarkdownTabDraft(draftScope, tabId, expected).catch(() => false))) {
        return false
      }
      // Route switched to another workspace while discard was in flight; do not mutate the new workspace's state.
      if (genRef.current !== gen) {
        return true
      }
      const wasOrphaned = orphanedIdsRef.current.has(tabId)
      if (wasOrphaned || !scopeRef.current.sessionTabsRef.current.some((t) => t.id === tabId)) {
        discardedIdsRef.current.add(tabId)
      }
      retryBlockedIdsRef.current.delete(tabId)
      forgetIndexedMarkdownDraft(tabId)
      syncPersisted(persistedRef.current.filter((d) => d.tabId !== tabId))
      if (wasOrphaned) {
        const nextIds = new Set(orphanedIdsRef.current)
        nextIds.delete(tabId)
        syncOrphanedIds(nextIds)
        removeOrphanedTabFromScope(scopeRef.current, tabId)
      }
      return true
    },
    [draftScope, forgetIndexedMarkdownDraft, syncOrphanedIds, syncPersisted]
  )

  return {
    orphanedMarkdownTabIds,
    orphanedMarkdownTabIdsRef: orphanedIdsRef,
    persistedOrphanedDrafts,
    mergeOrphanedMarkdownTabs,
    discardOrphanedMarkdownDraft,
    forgetIndexedMarkdownDraft
  }
}
