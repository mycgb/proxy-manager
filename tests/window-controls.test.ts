import { describe, expect, it, vi } from 'vitest'
import {
  createWindowControls,
  type WindowControlTarget
} from '../electron/app/window-controls'

interface TestTarget extends WindowControlTarget {
  maximized: boolean
  emit: (event: 'maximize' | 'unmaximize') => void
}

function makeTarget(initialMaximized = false): TestTarget {
  const listeners = new Map<string, Set<() => void>>()
  return {
    maximized: initialMaximized,
    minimize: vi.fn(),
    maximize: vi.fn(),
    unmaximize: vi.fn(),
    close: vi.fn(),
    isMaximized() {
      return this.maximized
    },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener()
    }
  }
}

describe('createWindowControls', () => {
  it('minimize / close 直接转发给窗口', () => {
    const target = makeTarget()
    const controls = createWindowControls(target)

    controls.handle('minimize')
    controls.handle('close')

    expect(target.minimize).toHaveBeenCalledTimes(1)
    expect(target.close).toHaveBeenCalledTimes(1)
    expect(target.maximize).not.toHaveBeenCalled()
  })

  it('toggle-maximize 在未最大化时最大化，已最大化时还原', () => {
    const target = makeTarget()
    const controls = createWindowControls(target)

    controls.handle('toggle-maximize')
    expect(target.maximize).toHaveBeenCalledTimes(1)
    expect(target.unmaximize).not.toHaveBeenCalled()

    target.maximized = true
    controls.handle('toggle-maximize')
    expect(target.unmaximize).toHaveBeenCalledTimes(1)
  })

  it('窗口 maximize / unmaximize 事件通知订阅者，退订后不再通知', () => {
    const target = makeTarget()
    const controls = createWindowControls(target)
    const a = vi.fn()
    const b = vi.fn()
    const offA = controls.subscribeMaximized(a)
    controls.subscribeMaximized(b)

    target.emit('maximize')
    expect(a).toHaveBeenCalledWith(true)
    expect(b).toHaveBeenCalledWith(true)

    offA()
    target.emit('unmaximize')
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenLastCalledWith(false)
    expect(controls.isMaximized()).toBe(false)
  })
})
