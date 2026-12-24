// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as layout from './compactLayout'
import { TourUiController, tourUiController } from './tourUiController'

describe('tourUiController', () => {
  beforeEach(() => {
    window.localStorage.clear()
    tourUiController.resetForTests()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    tourUiController.resetForTests()
    window.localStorage.clear()
  })

  it('publishes immutable typed snapshots and notifies subscribers', () => {
    const listener = vi.fn()
    const unsubscribe = tourUiController.subscribe(listener)
    const before = tourUiController.getSnapshot()

    const after = tourUiController.setActivePanel(null)

    expect(before).toMatchObject({ revision: 0, activePanel: 'explorer' })
    expect(after).toMatchObject({ revision: 1, activePanel: null })
    expect(before).not.toBe(after)
    expect(Object.isFrozen(before)).toBe(true)
    expect(Object.isFrozen(after)).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    tourUiController.setActivePanel(null)
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('defaults to the Explorer when no panel preference is stored', () => {
    expect(new TourUiController().getSnapshot().activePanel).toBe('explorer')
  })

  it('keeps phone drawers transient across navigation, reload and resize', () => {
    window.localStorage.setItem('runme.sidePanel.active', 'documentation')
    const compact = vi.spyOn(layout, 'isCompactLayout').mockReturnValue(true)
    const controller = new TourUiController()
    expect(controller.getSnapshot().activePanel).toBeNull()
    controller.setActivePanel('explorer')
    expect(new TourUiController().getSnapshot().activePanel).toBeNull()
    controller.setActivePanel('outline')
    controller.finishNavigation('explorer')
    expect(controller.getSnapshot().activePanel).toBe('outline')
    controller.finishNavigation('outline')
    expect(controller.getSnapshot().activePanel).toBeNull()
    expect(window.localStorage.getItem('runme.sidePanel.active')).toBe(
      'documentation'
    )

    compact.mockReturnValue(false)
    controller.syncLayout(layout.isCompactLayout())
    controller.finishNavigation('documentation')
    expect(controller.getSnapshot().activePanel).toBe('documentation')
    controller.setActivePanel(null)
    compact.mockReturnValue(true)
    controller.syncLayout(layout.isCompactLayout())
    controller.toggleActivePanel('explorer')
    compact.mockReturnValue(false)
    controller.syncLayout(layout.isCompactLayout())
    expect(controller.getSnapshot().activePanel).toBeNull()
  })

  it('selects the right panel on the first render of a layout change', () => {
    const compact = vi.spyOn(layout, 'isCompactLayout').mockReturnValue(false)
    const controller = new TourUiController()
    controller.setActivePanel('outline')
    compact.mockReturnValue(true)
    // The modal must stay closed before the provider's layout effect runs.
    expect(controller.getPanelForLayout(true)).toBeNull()
    controller.syncLayout(true)
    controller.setActivePanel('explorer')
    expect(controller.getPanelForLayout(true)).toBe('explorer')
    compact.mockReturnValue(false)
    expect(controller.getPanelForLayout(false)).toBe('outline')
    controller.syncLayout(false)
    expect(controller.getSnapshot().activePanel).toBe('outline')
    expect(controller.getPanelForLayout(true)).toBeNull()
  })

  it('supports imperative panel control that persists the view model', () => {
    tourUiController.setActivePanel('documentation')
    expect(tourUiController.getSnapshot().activePanel).toBe('documentation')
    expect(window.localStorage.getItem('runme.sidePanel.active')).toBe(
      'documentation'
    )

    tourUiController.toggleActivePanel('documentation')
    expect(tourUiController.getSnapshot().activePanel).toBeNull()
    expect(window.localStorage.getItem('runme.sidePanel.active')).toBeNull()
  })

  it('waits for the next revision without missing a state change', async () => {
    const before = tourUiController.getSnapshot()
    const waiting = tourUiController.waitForChange({
      afterRevision: before.revision,
      timeoutMs: 1_000,
    })

    tourUiController.setGoogleDriveAuthorized(true)

    await expect(waiting).resolves.toMatchObject({
      timedOut: false,
      googleDriveAuthorized: true,
      revision: before.revision + 1,
    })
  })

  it('returns immediately when the state already advanced', async () => {
    const before = tourUiController.getSnapshot()
    tourUiController.recordGoogleDriveFolderAdded()

    await expect(
      tourUiController.waitForChange({ afterRevision: before.revision })
    ).resolves.toMatchObject({
      timedOut: false,
      googleDriveFolderAddedCount: 1,
    })
  })

  it('times out without changing the snapshot', async () => {
    const before = tourUiController.getSnapshot()

    await expect(
      tourUiController.waitForChange({
        afterRevision: before.revision,
        timeoutMs: 1,
      })
    ).resolves.toEqual({ ...before, timedOut: true })
  })

  it('rejects invalid revisions and panel names', async () => {
    await expect(
      tourUiController.waitForChange({ afterRevision: 1 })
    ).rejects.toThrow('newer than the current revision')
    expect(() => tourUiController.setActivePanel('settings' as never)).toThrow(
      'activePanel must be'
    )
  })
})
