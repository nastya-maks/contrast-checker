// Contrast checker: WCAG 2.2 contrast of selected text against the fill behind it.

const MAX_TEXT = 40
const AA_NORMAL = 4.5
const AAA_NORMAL = 7
const AA_LARGE = 3
const AAA_LARGE = 4.5
const LARGE_PX = 24
const LARGE_BOLD_PX = (14 * 96) / 72

type Layer = { color: RGB; alpha: number; sourceId?: string; sourceName?: string }

type Item = {
  id: string
  name: string
  preview: string
  fg: string | null
  fgAlpha: number
  bg: string | null
  bgNodeId: string | null
  bgName: string | null
  bgSource: string | null
  bgSourceAlpha: number
  ratio: number | null
  large: boolean
  fontSize: number | null
  bold: boolean
  mixed: boolean
  aa: boolean | null
  aaa: boolean | null
  aaTarget: number
  aaaTarget: number
  note: string | null
}

type Outgoing =
  | {
      type: 'results'
      items: Item[]
      truncated: boolean
      selectedIds: string[]
      selectionLabel: string
      focusTextId: string
      focusRole: 'text' | 'bg'
      focusNodeId: string
      focusLayerName: string
    }
  | { type: 'idle'; reason: 'empty' | 'no-text' }

const UI_WIDTH_CLOSED = 300
const UI_WIDTH_OPEN = 600
const UI_HEIGHT = 520

figma.showUI(__html__, { width: UI_WIDTH_CLOSED, height: UI_HEIGHT, themeColors: true })

figma.ui.onmessage = (msg: {
  type?: string
  id?: string
  hex?: string
  width?: number
  height?: number
}) => {
  if (msg.type === 'resize' && typeof msg.width === 'number' && typeof msg.height === 'number') {
    const width = Math.min(UI_WIDTH_OPEN, Math.max(UI_WIDTH_CLOSED, Math.round(msg.width)))
    const height = Math.max(UI_HEIGHT, Math.round(msg.height))
    figma.ui.resize(width, height)
    return
  }
  if (msg.type === 'select' && msg.id) {
    void focusNode(msg.id)
    return
  }
  if (msg.type === 'set-fill' && msg.id && msg.hex && /^#[0-9a-fA-F]{6}$/.test(msg.hex)) {
    void setFill(msg.id, msg.hex)
  }
}

figma.on('selectionchange', schedule)

// dynamic-page refuses documentchange until every page is loaded.
void figma.loadAllPagesAsync().then(() => {
  // eslint-disable-next-line @figma/figma-plugins/dynamic-page-documentchange-event-advice
  figma.on('documentchange', schedule)
})

let pending: ReturnType<typeof setTimeout> | null = null

function schedule(): void {
  if (pending !== null) clearTimeout(pending)
  pending = setTimeout(() => {
    pending = null
    publish()
  }, 40)
}

function publish(): void {
  const selection = figma.currentPage.selection
  if (selection.length === 0) {
    figma.ui.postMessage({ type: 'idle', reason: 'empty' } satisfies Outgoing)
    return
  }

  const texts: TextNode[] = []
  let truncated = false
  for (const node of selection) {
    const found = collectText(node, MAX_TEXT - texts.length)
    texts.push(...found.nodes)
    if (found.truncated) truncated = true
    if (texts.length >= MAX_TEXT) break
  }

  if (texts.length === 0) {
    figma.ui.postMessage({ type: 'idle', reason: 'no-text' } satisfies Outgoing)
    return
  }

  const items = texts.map(checkText)
  const focus = resolveFocus(selection, texts, items)

  figma.ui.postMessage({
    type: 'results',
    items,
    truncated,
    selectedIds: texts.map((node) => node.id),
    selectionLabel: selectionTitle(selection),
    focusTextId: focus.textId,
    focusRole: focus.role,
    focusNodeId: focus.nodeId,
    focusLayerName: focus.layerName,
  } satisfies Outgoing)
}

function selectionTitle(selection: readonly SceneNode[]): string {
  if (selection.length === 1) return selection[0].name
  return selection.length + ' объектов'
}

function resolveFocus(
  selection: readonly SceneNode[],
  texts: TextNode[],
  items: Item[],
): { textId: string; role: 'text' | 'bg'; nodeId: string; layerName: string } {
  const directText = selection.find((node): node is TextNode => node.type === 'TEXT')
  if (directText) {
    return {
      textId: directText.id,
      role: 'text',
      nodeId: directText.id,
      layerName: directText.name,
    }
  }

  if (selection.length === 1) {
    const node = selection[0]
    const match = items.find((item) => item.bgNodeId === node.id)
    return {
      textId: match?.id ?? texts[0].id,
      role: 'bg',
      nodeId: node.id,
      layerName: node.name,
    }
  }

  return {
    textId: texts[0].id,
    role: 'text',
    nodeId: texts[0].id,
    layerName: texts[0].name,
  }
}

async function focusNode(id: string): Promise<void> {
  const node = await figma.getNodeByIdAsync(id)
  if (!node || node.type === 'DOCUMENT' || node.type === 'PAGE') return
  figma.currentPage.selection = [node]
  figma.viewport.scrollAndZoomIntoView([node])
}

async function setFill(id: string, hex: string): Promise<void> {
  const node = await figma.getNodeByIdAsync(id)
  if (!node || node.type === 'DOCUMENT' || node.type === 'PAGE' || !('fills' in node)) return
  if (node.locked) {
    figma.notify('Слой заблокирован')
    return
  }

  const color = hexToRgb(hex)
  const existing = node.fills
  try {
    if (existing === figma.mixed || !Array.isArray(existing) || existing.length === 0) {
      node.fills = [{ type: 'SOLID', color }]
      return
    }
    const paints = existing.slice()
    for (let i = paints.length - 1; i >= 0; i--) {
      const paint = paints[i]
      if (paint.visible === false) continue
      paints[i] = paint.type === 'SOLID'
        ? { type: 'SOLID', color, opacity: paint.opacity ?? 1, visible: true }
        : { type: 'SOLID', color }
      node.fills = paints
      return
    }
    node.fills = [{ type: 'SOLID', color }]
  } catch {
    figma.notify('Не удалось изменить цвет')
  }
}

function collectText(
  node: SceneNode,
  limit: number,
): { nodes: TextNode[]; truncated: boolean } {
  const nodes: TextNode[] = []
  let truncated = false

  const visit = (current: SceneNode): void => {
    if (truncated || current.visible === false) return
    if (current.type === 'TEXT') {
      if (nodes.length >= limit) {
        truncated = true
        return
      }
      nodes.push(current)
      return
    }
    if ('children' in current) {
      for (const child of current.children) visit(child)
    }
  }

  visit(node)
  return { nodes, truncated }
}

type SegmentCheck = {
  ratio: number | null
  large: boolean
  fontSize: number
  bold: boolean
  fg: string | null
  fgAlpha: number
  bg: string | null
  bgNodeId: string | null
  bgName: string | null
  bgSource: string | null
  bgSourceAlpha: number
  preview: string
  aa: boolean | null
  aaa: boolean | null
  aaTarget: number
  aaaTarget: number
  note: string | null
}

function checkText(node: TextNode): Item {
  const segments = node
    .getStyledTextSegments(['fills', 'fontSize', 'fontWeight'])
    .filter((segment) => segment.characters.trim().length > 0)

  const usable = segments.length > 0 ? segments : node.getStyledTextSegments(['fills', 'fontSize', 'fontWeight'])
  const checked = usable.map((segment) => checkSegment(node, segment))
  const measurable = checked.filter((segment) => segment.ratio !== null)
  const unmeasured = checked.filter((segment) => segment.ratio === null)
  const mixed = new Set(usable.map((segment) => `${segment.fontSize}:${segment.fontWeight}:${segment.fills.map(paintKey).join(',')}`)).size > 1

  if (measurable.length === 0) {
    const first = checked[0]
    return {
      id: node.id,
      name: node.name,
      preview: first?.preview ?? '',
      fg: first?.fg ?? null,
      fgAlpha: first?.fgAlpha ?? 1,
      bg: first?.bg ?? null,
      bgNodeId: first?.bgNodeId ?? null,
      bgName: first?.bgName ?? null,
      bgSource: first?.bgSource ?? null,
      bgSourceAlpha: first?.bgSourceAlpha ?? 1,
      ratio: null,
      large: first?.large ?? false,
      fontSize: first?.fontSize ?? null,
      bold: first?.bold ?? false,
      mixed,
      aa: null,
      aaa: null,
      aaTarget: first?.aaTarget ?? AA_NORMAL,
      aaaTarget: first?.aaaTarget ?? AAA_NORMAL,
      note: first?.note ?? 'Не удалось посчитать контраст',
    }
  }

  const worst = measurable.reduce((best, segment) => (segment.ratio! < best.ratio! ? segment : best))
  const extra = unmeasured[0]?.note
  const styleNote = mixed ? 'В слое несколько стилей — показан самый слабый контраст.' : null
  const note = [worst.note, extra, styleNote].filter(Boolean).join(' ') || null

  return {
    id: node.id,
    name: node.name,
    preview: worst.preview,
    fg: worst.fg,
    fgAlpha: worst.fgAlpha,
    bg: worst.bg,
    bgNodeId: worst.bgNodeId,
    bgName: worst.bgName,
    bgSource: worst.bgSource,
    bgSourceAlpha: worst.bgSourceAlpha,
    ratio: worst.ratio,
    large: worst.large,
    fontSize: worst.fontSize,
    bold: worst.bold,
    mixed,
    aa: unmeasured.length === 0 && measurable.every((segment) => segment.aa === true),
    aaa: unmeasured.length === 0 && measurable.every((segment) => segment.aaa === true),
    aaTarget: worst.aaTarget,
    aaaTarget: worst.aaaTarget,
    note,
  }
}

function checkSegment(
  node: TextNode,
  segment: { characters: string; fills: Paint[]; fontSize: number; fontWeight: number },
): SegmentCheck {
  const large = isLarge(segment.fontSize, segment.fontWeight)
  const bold = segment.fontWeight >= 700
  const aaTarget = large ? AA_LARGE : AA_NORMAL
  const aaaTarget = large ? AAA_LARGE : AAA_NORMAL
  const preview = segment.characters.replace(/\s+/g, ' ').trim().slice(0, 42)
  const base = {
    large,
    fontSize: segment.fontSize,
    bold,
    preview,
    aaTarget,
    aaaTarget,
    fg: null as string | null,
    fgAlpha: 1,
    bg: null as string | null,
    bgNodeId: null as string | null,
    bgName: null as string | null,
    bgSource: null as string | null,
    bgSourceAlpha: 1,
    ratio: null as number | null,
    aa: null as boolean | null,
    aaa: null as boolean | null,
  }

  const paint = resolvePaintStack(segment.fills)
  if (paint === 'unsupported') {
    return { ...base, note: 'У текста градиент или изображение — одно число контраста для него не считается.' }
  }
  if (!paint) {
    return { ...base, note: 'У текста нет заливки.' }
  }

  const textAlpha = paint.alpha * node.opacity
  const fgHex = toHex(paint.color)
  const behind = backgroundBehind(node)
  if (behind === 'unsupported') {
    return { ...base, fg: fgHex, fgAlpha: textAlpha, note: 'Фон — градиент или изображение. Для него одно число контраста не считается.' }
  }
  if (!behind) {
    return { ...base, fg: fgHex, fgAlpha: textAlpha, note: 'Фон не найден. Поместите текст во фрейм со сплошной заливкой.' }
  }

  const effective = over(paint.color, textAlpha, behind.color)
  const ratio = contrast(effective, behind.color)
  const notes = [
    textAlpha < 0.999 ? 'Прозрачность текста учтена при наложении на фон.' : null,
    behind.assumedWhite ? 'Прозрачный фон посчитан поверх белого.' : null,
  ].filter(Boolean)

  return {
    ...base,
    fg: fgHex,
    fgAlpha: textAlpha,
    bg: toHex(behind.color),
    bgNodeId: behind.sourceId,
    bgName: behind.sourceName,
    bgSource: toHex(behind.sourceColor),
    bgSourceAlpha: behind.sourceAlpha,
    ratio,
    aa: ratio >= aaTarget,
    aaa: ratio >= aaaTarget,
    note: notes.join(' ') || null,
  }
}

function isLarge(fontSize: number, fontWeight: number): boolean {
  return fontSize >= LARGE_PX || (fontWeight >= 700 && fontSize >= LARGE_BOLD_PX)
}

function backgroundBehind(node: SceneNode): {
  color: RGB
  assumedWhite: boolean
  sourceId: string | null
  sourceName: string | null
  sourceColor: RGB
  sourceAlpha: number
} | 'unsupported' | null {
  const bounds = node.absoluteBoundingBox
  if (!bounds) return null

  const layers: Layer[] = []
  let current: BaseNode | null = node

  while (current.parent && current.parent.type !== 'DOCUMENT') {
    const parent: BaseNode = current.parent
    if ('children' in parent) {
      const index = parent.children.indexOf(current as SceneNode)
      for (let i = index - 1; i >= 0; i--) {
        const found = collectCovering(parent.children[i], bounds, 0, { n: 0 }, layers)
        if (found === 'unsupported') return layersCover(layers) ? flatten(layers) : 'unsupported'
        if (layersCover(layers)) return flatten(layers)
      }
    }

    if (parent.type !== 'PAGE' && 'fills' in parent) {
      const paint = paintOf(parent as SceneNode)
      if (paint === 'unsupported') return layersCover(layers) ? flatten(layers) : 'unsupported'
      if (paint) {
        layers.push(paint)
        if (paint.alpha >= 0.999) return flatten(layers)
      }
    }

    current = parent
  }

  return layers.length > 0 ? flatten(layers) : null
}

function collectCovering(
  node: SceneNode,
  bounds: Rect,
  depth: number,
  budget: { n: number },
  into: Layer[],
): 'unsupported' | null {
  if (node.visible === false) return null
  if (budget.n++ > 250) return null
  const box = node.absoluteBoundingBox
  if (!box || !coversCenter(box, bounds)) return null

  if (depth < 8 && 'children' in node) {
    for (let i = node.children.length - 1; i >= 0; i--) {
      const found = collectCovering(node.children[i], bounds, depth + 1, budget, into)
      if (found === 'unsupported') return 'unsupported'
      if (layersCover(into)) return null
    }
  }

  const paint = paintOf(node)
  if (paint === 'unsupported') return layersCover(into) ? null : 'unsupported'
  if (paint) into.push(paint)
  return null
}

function paintOf(node: SceneNode): Layer | 'unsupported' | null {
  if (!('fills' in node)) return null
  if (node.fills === figma.mixed) return 'unsupported'
  const resolved = resolvePaintStack(node.fills)
  if (resolved === 'unsupported' || !resolved) return resolved
  const alpha = resolved.alpha * ('opacity' in node ? node.opacity : 1)
  if (alpha <= 0.001) return null
  return { color: resolved.color, alpha, sourceId: node.id, sourceName: node.name }
}

function resolvePaintStack(paints: readonly Paint[]): { color: RGB; alpha: number } | 'unsupported' | null {
  const stack: Layer[] = []
  for (let i = paints.length - 1; i >= 0; i--) {
    const paint = paints[i]
    if (paint.visible === false) continue
    if (paint.type !== 'SOLID') {
      return coverage(stack) >= 0.999 ? flattenStack(stack) : 'unsupported'
    }
    stack.push({ color: paint.color, alpha: paint.opacity ?? 1 })
    if (coverage(stack) >= 0.999) break
  }
  if (stack.length === 0) return null
  const flat = flattenStack(stack)
  return flat.alpha <= 0.001 ? null : flat
}

function flattenStack(stack: Layer[]): { color: RGB; alpha: number } {
  let color: RGB = { r: 0, g: 0, b: 0 }
  let alpha = 0
  for (let i = stack.length - 1; i >= 0; i--) {
    const source = clamp01(stack[i].alpha)
    const out = source + alpha * (1 - source)
    if (out === 0) continue
    color = {
      r: (stack[i].color.r * source + color.r * alpha * (1 - source)) / out,
      g: (stack[i].color.g * source + color.g * alpha * (1 - source)) / out,
      b: (stack[i].color.b * source + color.b * alpha * (1 - source)) / out,
    }
    alpha = out
  }
  return { color, alpha }
}

function coverage(stack: Layer[]): number {
  return flattenStack(stack).alpha
}

function flatten(layers: Layer[]): {
  color: RGB
  assumedWhite: boolean
  sourceId: string | null
  sourceName: string | null
  sourceColor: RGB
  sourceAlpha: number
} {
  let straight: RGB = { r: 0, g: 0, b: 0 }
  let alpha = 0
  for (let i = layers.length - 1; i >= 0; i--) {
    const source = clamp01(layers[i].alpha)
    straight = {
      r: layers[i].color.r * source + straight.r * (1 - source),
      g: layers[i].color.g * source + straight.g * (1 - source),
      b: layers[i].color.b * source + straight.b * (1 - source),
    }
    alpha = source + alpha * (1 - source)
  }
  const assumedWhite = alpha < 0.999
  const front = layers[0]
  const source = {
    sourceId: front?.sourceId ?? null,
    sourceName: front?.sourceName ?? null,
    sourceColor: front?.color ?? { r: 1, g: 1, b: 1 },
    sourceAlpha: front?.alpha ?? 1,
  }
  if (!assumedWhite) {
    return {
      color: { r: straight.r / alpha, g: straight.g / alpha, b: straight.b / alpha },
      assumedWhite: false,
      ...source,
    }
  }
  return {
    color: {
      r: straight.r + (1 - alpha),
      g: straight.g + (1 - alpha),
      b: straight.b + (1 - alpha),
    },
    assumedWhite: true,
    ...source,
  }
}

function layersCover(layers: Layer[]): boolean {
  return coverage(layers) >= 0.999
}

function coversCenter(box: Rect, target: Rect): boolean {
  const x = target.x + target.width / 2
  const y = target.y + target.height / 2
  return x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height
}

function over(fg: RGB, fgAlpha: number, bg: RGB): RGB {
  const alpha = clamp01(fgAlpha)
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
  }
}

function contrast(a: RGB, b: RGB): number {
  const lighter = Math.max(luminance(a), luminance(b))
  const darker = Math.min(luminance(a), luminance(b))
  return (lighter + 0.05) / (darker + 0.05)
}

function luminance(color: RGB): number {
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b)
}

function channel(value: number): number {
  const c = clamp01(value)
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function hexToRgb(hex: string): RGB {
  return {
    r: parseInt(hex.slice(1, 3), 16) / 255,
    g: parseInt(hex.slice(3, 5), 16) / 255,
    b: parseInt(hex.slice(5, 7), 16) / 255,
  }
}

function toHex(color: RGB): string {
  const part = (value: number) => Math.round(clamp01(value) * 255).toString(16).padStart(2, '0')
  return `#${part(color.r)}${part(color.g)}${part(color.b)}`.toUpperCase()
}

function paintKey(paint: Paint): string {
  if (paint.type !== 'SOLID' || paint.visible === false) return paint.type
  return `${paint.color.r},${paint.color.g},${paint.color.b},${paint.opacity ?? 1}`
}

schedule()
