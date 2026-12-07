import ExpoModulesCore
import UIKit

struct OniPixelSceneLayer: Record {
  /// The name of a PNG in the module's pixel-scene bundle.
  @Field var image: String = ""
  /// Rows the layer still sits below its place on each reveal step.
  @Field var drops: [Int] = []
}

public final class OniPixelSceneModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OniPixelScene")

    View(OniPixelSceneView.self) {
      Events("onRevealEnd", "onDissolveEnd")
      Prop("pixelSize") { (view: OniPixelSceneView, value: Double) in view.pixelSize = CGFloat(value) }
      Prop("layers") { (view: OniPixelSceneView, value: [OniPixelSceneLayer]) in view.setLayers(value) }
      Prop("reveal") { (view: OniPixelSceneView, value: [Double]) in view.reveal = value }
      Prop("revealEdge") { (view: OniPixelSceneView, value: Double) in view.revealEdge = value }
      Prop("stepMs") { (view: OniPixelSceneView, value: Double) in view.stepSeconds = value / 1000 }
      Prop("hiddenColor") { (view: OniPixelSceneView, value: Int) in view.setHiddenColor(value) }
      Prop("dissolveSteps") { (view: OniPixelSceneView, value: Int) in view.dissolveSteps = value }
      Prop("dissolveStepMs") { (view: OniPixelSceneView, value: Double) in view.dissolveStepSeconds = value / 1000 }
      Prop("dissolving") { (view: OniPixelSceneView, value: Bool) in view.setDissolving(value) }
    }
  }
}

/// A layered pixel-art scene, scaled without smoothing, which React Native's image views cannot
/// do. It blooms out of a flat colour from the view's centre while its layers settle into place,
/// and later dissolves. Steps follow the clock, so a busy main thread drops steps instead of
/// slowing the scene.
final class OniPixelSceneView: ExpoView {
  let onRevealEnd = EventDispatcher()
  let onDissolveEnd = EventDispatcher()

  var pixelSize: CGFloat = 3
  var reveal: [Double] = []
  var revealEdge = 0.22
  var stepSeconds = 0.083
  var dissolveSteps = 4
  var dissolveStepSeconds = 0.07

  private struct Bitmap {
    let pixels: [UInt32]
    let width: Int
    let height: Int
    let drops: [Int]
  }

  // Thresholds of the 4×4 ordered dither, in (0, 1).
  private static let bayer: [Double] = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map { ($0 + 0.5) / 16 }

  private let sceneLayer = CALayer()
  private var bitmaps: [Bitmap] = []
  private var hiddenColor: UInt32 = 0
  private var timer: Timer?
  private var startedAt: CFTimeInterval?
  private var dissolveStartedAt: CFTimeInterval?
  private var drawnStep = -1
  private var drawnDissolve = -1
  private var revealEnded = false
  private var dissolveEnded = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    clipsToBounds = true
    sceneLayer.magnificationFilter = .nearest
    sceneLayer.minificationFilter = .nearest
    layer.addSublayer(sceneLayer)
  }

  deinit {
    timer?.invalidate()
  }

  func setLayers(_ layers: [OniPixelSceneLayer]) {
    let bundle = Bundle(for: Self.self).url(forResource: "OniPixelScenes", withExtension: "bundle").flatMap(Bundle.init(url:))
    bitmaps = layers.compactMap { layer in
      guard let image = UIImage(named: layer.image, in: bundle, compatibleWith: nil)?.cgImage else { return nil }
      return Self.decode(image, drops: layer.drops)
    }
    start()
  }

  /// `0xRRGGBB`, the colour of everything the reveal has not reached yet.
  func setHiddenColor(_ rgb: Int) {
    let red = UInt32((rgb >> 16) & 0xFF), green = UInt32((rgb >> 8) & 0xFF), blue = UInt32(rgb & 0xFF)
    hiddenColor = (0xFF << 24) | (blue << 16) | (green << 8) | red
    redraw(force: true)
  }

  func setDissolving(_ dissolving: Bool) {
    guard dissolving, dissolveStartedAt == nil else { return }
    dissolveStartedAt = CACurrentMediaTime()
    start()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      timer?.invalidate()
      timer = nil
    } else if dissolveEnded == false {
      start()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if startedAt == nil { start() }
    redraw(force: true)
  }

  private func start() {
    guard window != nil, !bitmaps.isEmpty, bounds.width > 0, bounds.height > 0 else { return }
    if startedAt == nil { startedAt = CACurrentMediaTime() }
    if timer == nil {
      let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] _ in self?.tick() }
      RunLoop.main.add(timer, forMode: .common)
      self.timer = timer
    }
    tick()
  }

  private func tick() {
    redraw(force: false)
    guard let startedAt else { return }
    let step = Int((CACurrentMediaTime() - startedAt) / stepSeconds)
    if !revealEnded, step >= reveal.count {
      revealEnded = true
      onRevealEnd([:])
    }
    if let dissolveStartedAt, Int((CACurrentMediaTime() - dissolveStartedAt) / dissolveStepSeconds) >= dissolveSteps {
      timer?.invalidate()
      timer = nil
      if !dissolveEnded {
        dissolveEnded = true
        onDissolveEnd([:])
      }
    } else if revealEnded, dissolveStartedAt == nil {
      // Nothing moves between the reveal and the dissolve.
      timer?.invalidate()
      timer = nil
    }
  }

  private func redraw(force: Bool) {
    guard let startedAt, let sky = bitmaps.first, bounds.width > 0, bounds.height > 0 else { return }
    let now = CACurrentMediaTime()
    let step = min(Int((now - startedAt) / stepSeconds), reveal.count)
    let dissolve = dissolveStartedAt.map { min(Int((now - $0) / dissolveStepSeconds) + 1, dissolveSteps) } ?? 0
    guard force || step != drawnStep || dissolve != drawnDissolve else { return }
    drawnStep = step
    drawnDissolve = dissolve

    // An even viewport keeps the scene's centre on the view's centre, where the caller draws on top.
    let width = 2 * Int(ceil(bounds.width / pixelSize / 2))
    let height = 2 * Int(ceil(bounds.height / pixelSize / 2))
    let left = sky.width / 2 - width / 2
    let top = sky.height / 2 - height / 2
    let shown = step < reveal.count ? reveal[step] : Double.infinity
    let gone = Double(dissolve) / Double(max(1, dissolveSteps))
    let reach = hypot(Double(width) / 2, Double(height) / 2)
    var output = [UInt32](repeating: 0, count: width * height)
    for y in 0..<height {
      let sceneY = top + y
      for x in 0..<width {
        let sceneX = left + x
        // The reveal and the dissolve step in 2-px cells, the size of the mark's own cells.
        // Typed parts: as one expression, Xcode 26's type checker gives up on it.
        let cellRow: Int = (sceneY >> 1) & 3
        let cellColumn: Int = (sceneX >> 1) & 3
        let threshold = Self.bayer[cellRow * 4 + cellColumn]
        if dissolve > 0, threshold < gone { continue }
        let distance = hypot(Double(x - width / 2), Double(y - height / 2)) / reach
        if distance + (threshold - 0.5) * revealEdge >= shown {
          output[y * width + x] = hiddenColor
          continue
        }
        let column = min(max(sceneX, 0), sky.width - 1)
        for bitmap in bitmaps.reversed() {
          let drop = step < bitmap.drops.count ? bitmap.drops[step] : 0
          let row = min(max(sceneY - drop, 0), bitmap.height - 1)
          let pixel = bitmap.pixels[row * bitmap.width + column]
          if pixel >> 24 != 0 {
            output[y * width + x] = pixel
            break
          }
        }
      }
    }

    let scale = window?.screen.scale ?? UIScreen.main.scale
    let size = CGSize(width: CGFloat(width) * pixelSize, height: CGFloat(height) * pixelSize)
    let snap = { (value: CGFloat) in (value * scale).rounded() / scale }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    sceneLayer.frame = CGRect(x: snap(bounds.midX - size.width / 2), y: snap(bounds.midY - size.height / 2), width: size.width, height: size.height)
    sceneLayer.contents = Self.image(output, width: width, height: height)
    CATransaction.commit()
  }

  private static let colorSpace = CGColorSpaceCreateDeviceRGB()
  // RGBA bytes in memory, read as little-endian words: alpha is the top byte.
  private static let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue

  private static func decode(_ image: CGImage, drops: [Int]) -> Bitmap? {
    var pixels = [UInt32](repeating: 0, count: image.width * image.height)
    let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(data: buffer.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4, space: colorSpace, bitmapInfo: bitmapInfo) else { return false }
      context.interpolationQuality = .none
      context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
      return true
    }
    return drawn ? Bitmap(pixels: pixels, width: image.width, height: image.height, drops: drops) : nil
  }

  private static func image(_ pixels: [UInt32], width: Int, height: Int) -> CGImage? {
    let data = pixels.withUnsafeBufferPointer { Data(buffer: $0) }
    guard let provider = CGDataProvider(data: data as CFData) else { return nil }
    return CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4, space: colorSpace, bitmapInfo: CGBitmapInfo(rawValue: bitmapInfo), provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
  }
}
