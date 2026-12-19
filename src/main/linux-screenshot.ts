import { readFile, unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { nativeImage, type DesktopCapturerSource, type Display, type NativeImage } from 'electron'
import { sessionBus, Variant, type Message } from 'dbus-native'

const PORTAL = 'org.freedesktop.portal.Desktop'
const PORTAL_PATH = '/org/freedesktop/portal/desktop'
const SCREENSHOT = 'org.freedesktop.portal.Screenshot'
const REQUEST = 'org.freedesktop.portal.Request'
const REQUEST_ROOT = '/org/freedesktop/portal/desktop/request'
const RESPONSE_TIMEOUT = 10 * 1000

interface PortalResponse {
  code: number
  results: Record<string, unknown>
}

let tokenSeq = 0

/**
 * A full-desktop screenshot through the XDG Screenshot portal. Chromium's
 * desktopCapturer on Wayland either asks to share the screen on every call
 * (PipeWire) or returns an all-black image under XWayland, while this portal
 * call captures silently. GNOME saves it to ~/图片/Screenshot.png and returns
 * the file URI; it is read and removed here so the app leaves no files behind.
 */
export async function takePortalScreenshot(): Promise<NativeImage> {
  const bus = sessionBus()
  const token = `shiping_screenshot_${process.pid}_${++tokenSeq}`
  let path = ''
  let timer: NodeJS.Timeout | undefined
  let onMessage: ((message: Message) => void) | undefined
  try {
    await bus.getId()
    const sender = (bus.name ?? '').slice(1).replace(/\./g, '_')
    path = `${REQUEST_ROOT}/${sender}/${token}`

    let resolveResponse!: (response: PortalResponse) => void
    let rejectResponse!: (error: Error) => void
    const response = new Promise<PortalResponse>((resolve, reject) => {
      resolveResponse = resolve
      rejectResponse = reject
    })
    onMessage = (message: Message): void => {
      if (message.type !== 4) return
      if (message.interface !== REQUEST || message.member !== 'Response') return
      if (message.path !== path) return
      const [code, results] = message.body ?? []
      resolveResponse({ code: Number(code), results: (results as Record<string, unknown>) ?? {} })
    }
    bus.connection.on('message', onMessage)
    timer = setTimeout(
      () => rejectResponse(new Error('Timed out waiting for the screenshot portal')),
      RESPONSE_TIMEOUT
    )
    await bus.addMatch(`type='signal',interface='${REQUEST}',member='Response'`)

    const result = await bus.invoke<unknown>({
      destination: PORTAL,
      path: PORTAL_PATH,
      interface: SCREENSHOT,
      member: 'Screenshot',
      signature: 'sa{sv}',
      body: [
        '',
        {
          handle_token: new Variant('s', token),
          interactive: new Variant('b', false)
        }
      ]
    })
    // A single out argument comes back unwrapped, several as an array
    const handle = typeof result === 'string' ? result : Array.isArray(result) ? result[0] : ''
    if (typeof handle === 'string' && handle) path = handle

    const { code, results } = await response
    if (code !== 0) throw new Error(`The screenshot portal refused with response code ${code}`)
    const uri = results.uri
    if (typeof uri !== 'string' || !uri) throw new Error('The screenshot portal returned no image')
    const file = uri.startsWith('file:') ? fileURLToPath(uri) : uri
    const image = nativeImage.createFromBuffer(await readFile(file))
    if (image.isEmpty()) throw new Error('The screenshot portal returned an empty image')
    await unlink(file).catch(() => {})
    return image
  } finally {
    if (timer) clearTimeout(timer)
    if (onMessage) bus.connection.removeListener('message', onMessage)
    await bus.close().catch(() => {})
  }
}

/** Where a display sits in the full-desktop portal screenshot, in image pixels */
export function displayCropRect(
  display: Display,
  displays: Display[],
  imageSize: Electron.Size
): Electron.Rectangle {
  const all = displays.length ? displays : [display]
  const minX = Math.min(...all.map((d) => d.bounds.x))
  const minY = Math.min(...all.map((d) => d.bounds.y))
  const maxX = Math.max(...all.map((d) => d.bounds.x + d.bounds.width))
  const maxY = Math.max(...all.map((d) => d.bounds.y + d.bounds.height))
  const scaleX = imageSize.width / Math.max(1, maxX - minX)
  const scaleY = imageSize.height / Math.max(1, maxY - minY)
  const clamp = (value: number, min: number, max: number): number =>
    Math.min(Math.max(value, min), max)
  const x = clamp(
    Math.round((display.bounds.x - minX) * scaleX),
    0,
    Math.max(0, imageSize.width - 1)
  )
  const y = clamp(
    Math.round((display.bounds.y - minY) * scaleY),
    0,
    Math.max(0, imageSize.height - 1)
  )
  return {
    x,
    y,
    width: clamp(Math.round(display.bounds.width * scaleX), 1, imageSize.width - x),
    height: clamp(Math.round(display.bounds.height * scaleY), 1, imageSize.height - y)
  }
}

function fitThumbnail(image: NativeImage, size: Electron.Size): NativeImage {
  const current = image.getSize()
  if (size.width <= 0 || size.height <= 0) return image
  const scale = Math.min(size.width / current.width, size.height / current.height, 1)
  if (!Number.isFinite(scale) || scale >= 1) return image
  return image.resize({
    width: Math.max(1, Math.round(current.width * scale)),
    height: Math.max(1, Math.round(current.height * scale)),
    quality: 'best'
  })
}

/** One capture source per display, cut out of the portal screenshot */
export async function captureDisplaysViaPortal(
  displays: Display[],
  thumbnailSize: Electron.Size
): Promise<DesktopCapturerSource[]> {
  const image = await takePortalScreenshot()
  const imageSize = image.getSize()
  return displays.map((display, index) => {
    const rect = displayCropRect(display, displays, imageSize)
    return {
      id: String(display.id),
      name: display.label || `Screen ${index + 1}`,
      thumbnail: fitThumbnail(image.crop(rect), thumbnailSize),
      display_id: String(display.id),
      appIcon: null as unknown as NativeImage
    }
  })
}
