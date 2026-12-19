const { test } = require('node:test')
const assert = require('node:assert/strict')
const load = require('./load-source.cjs')

function fakeImage(width, height) {
  return {
    size: { width, height },
    cropRect: null,
    resizeSize: null,
    getSize() {
      return this.size
    },
    isEmpty() {
      return this.size.width === 0 || this.size.height === 0
    },
    crop(rect) {
      const copy = fakeImage(rect.width, rect.height)
      copy.cropRect = rect
      return copy
    },
    resize(size) {
      const copy = fakeImage(size.width, size.height)
      copy.resizeSize = size
      return copy
    }
  }
}

/** Loads the module against a fake portal that answers Screenshot once */
function setupPortal({
  code = 0,
  uri = 'file:///tmp/shot%20file.png',
  handleAsArray = false
} = {}) {
  const listeners = []
  const calls = []
  const unlinked = []
  const image = fakeImage(1920, 1200)
  const bus = {
    name: ':1.42',
    connection: {
      on(event, listener) {
        if (event === 'message') listeners.push(listener)
      },
      removeListener(event, listener) {
        const index = listeners.indexOf(listener)
        if (event === 'message' && index >= 0) listeners.splice(index, 1)
      }
    },
    getId: async () => ':1.42',
    addMatch: async () => {},
    invoke: async (message) => {
      calls.push(message)
      const token = message.body[1].handle_token.value
      const path = `/org/freedesktop/portal/desktop/request/1_42/${token}`
      queueMicrotask(() => {
        for (const listener of [...listeners]) {
          listener({
            type: 4,
            interface: 'org.freedesktop.portal.Request',
            member: 'Response',
            path,
            body: [code, uri ? { uri } : {}]
          })
        }
      })
      return handleAsArray ? [path] : path
    },
    close: async () => {}
  }
  const mocks = {
    electron: {
      nativeImage: {
        createFromBuffer: () => image
      }
    },
    'dbus-native': {
      Variant: class Variant {
        constructor(signature, value) {
          this.signature = signature
          this.value = value
        }
      },
      sessionBus: () => bus
    },
    'node:fs/promises': {
      readFile: async (file) => {
        assert.equal(file, '/tmp/shot file.png')
        return Buffer.from('png')
      },
      unlink: async (file) => {
        unlinked.push(file)
      }
    }
  }
  const mod = load('src/main/linux-screenshot.ts', mocks)
  return { mod, calls, unlinked, listeners, image }
}

test('the portal screenshot is requested non-interactively and its file removed', async () => {
  const { mod, calls, unlinked, listeners } = setupPortal()
  const image = await mod.takePortalScreenshot()
  assert.equal(image.getSize().width, 1920)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].interface, 'org.freedesktop.portal.Screenshot')
  assert.equal(calls[0].member, 'Screenshot')
  assert.equal(calls[0].signature, 'sa{sv}')
  assert.equal(calls[0].body[0], '')
  assert.equal(calls[0].body[1].interactive.value, false)
  assert.equal(typeof calls[0].body[1].handle_token.value, 'string')
  assert.deepEqual(unlinked, ['/tmp/shot file.png'])
  assert.equal(listeners.length, 0)
})

test('a portal handle returned as an array is understood too', async () => {
  const { mod } = setupPortal({ handleAsArray: true })
  const image = await mod.takePortalScreenshot()
  assert.equal(image.getSize().width, 1920)
})

test('a refused screenshot rejects instead of returning a blank image', async () => {
  const { mod, unlinked } = setupPortal({ code: 1, uri: '' })
  await assert.rejects(mod.takePortalScreenshot(), /response code 1/)
  assert.deepEqual(unlinked, [])
})

test('a display is cut out of the full-desktop screenshot', () => {
  const { mod } = setupPortal()
  const left = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }
  const right = { id: 2, bounds: { x: 1920, y: 0, width: 1280, height: 720 } }
  const image = { width: 3200, height: 1080 }
  assert.deepEqual(mod.displayCropRect(left, [left, right], image), {
    x: 0,
    y: 0,
    width: 1920,
    height: 1080
  })
  assert.deepEqual(mod.displayCropRect(right, [left, right], image), {
    x: 1920,
    y: 0,
    width: 1280,
    height: 720
  })
})

test('scaled and negative-origin desktops map to image pixels', () => {
  const { mod } = setupPortal()
  const scaled = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1200 } }
  assert.deepEqual(mod.displayCropRect(scaled, [scaled], { width: 3840, height: 2400 }), {
    x: 0,
    y: 0,
    width: 3840,
    height: 2400
  })

  const left = { id: 1, bounds: { x: -1920, y: 0, width: 1920, height: 1080 } }
  const primary = { id: 2, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }
  const image = { width: 3840, height: 1080 }
  assert.deepEqual(mod.displayCropRect(left, [left, primary], image), {
    x: 0,
    y: 0,
    width: 1920,
    height: 1080
  })
  assert.deepEqual(mod.displayCropRect(primary, [left, primary], image), {
    x: 1920,
    y: 0,
    width: 1920,
    height: 1080
  })
})

test('each display becomes a capture source matching its Display.id', async () => {
  const { mod } = setupPortal()
  const display = { id: 7, label: '内置显示器', bounds: { x: 0, y: 0, width: 1920, height: 1200 } }
  const sources = await mod.captureDisplaysViaPortal([display], { width: 960, height: 600 })
  assert.equal(sources.length, 1)
  assert.equal(sources[0].display_id, '7')
  assert.equal(sources[0].name, '内置显示器')
  assert.deepEqual(sources[0].thumbnail.getSize(), { width: 960, height: 600 })
})

test('a Wayland capture goes through the portal and falls back to desktopCapturer on failure', async (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
  t.after(() => Object.defineProperty(process, 'platform', platform))

  const portalCalls = []
  const desktopCalls = []
  const source = { display_id: '1', thumbnail: fakeImage(100, 100) }
  const mocks = {
    electron: {
      desktopCapturer: {
        getSources: async (options) => {
          desktopCalls.push(options)
          return [source]
        }
      },
      ipcMain: { handle: () => {} },
      screen: { getAllDisplays: () => [] },
      nativeImage: {}
    },
    './settings': { settings: {} },
    './linux-screenshot': {
      captureDisplaysViaPortal: async () => {
        portalCalls.push(true)
        return [source]
      }
    },
    './wayland-shortcuts': { isWaylandSession: () => true }
  }
  const mod = load('src/main/take-screenshot.ts', mocks)
  const display = { id: 1, bounds: { x: 0, y: 0, width: 100, height: 100 } }

  const viaPortal = await mod.captureScreens({ width: 100, height: 100 }, [display])
  assert.equal(viaPortal.length, 1)
  assert.equal(portalCalls.length, 1)
  assert.equal(desktopCalls.length, 0)

  mocks['./linux-screenshot'].captureDisplaysViaPortal = async () => {
    throw new Error('no portal')
  }
  t.mock.method(console, 'warn', () => {})
  const fallback = await mod.captureScreens({ width: 100, height: 100 }, [display])
  assert.equal(fallback.length, 1)
  assert.equal(desktopCalls.length, 1)
})
