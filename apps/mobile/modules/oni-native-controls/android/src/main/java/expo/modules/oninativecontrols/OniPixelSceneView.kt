package expo.modules.oninativecontrols

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.os.SystemClock
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import kotlin.math.ceil
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

class OniPixelSceneLayer : Record {
  /** The name of a drawable in this module's `drawable-nodpi`. */
  @Field val image: String = ""

  /** Rows the layer still sits below its place on each reveal step. */
  @Field val drops: List<Int> = emptyList()
}

class OniPixelSceneModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OniPixelScene")

    View(OniPixelSceneView::class) {
      Events("onRevealEnd", "onDissolveEnd")
      Prop("pixelSize") { view: OniPixelSceneView, value: Float -> view.pixelSize = value }
      Prop("layers") { view: OniPixelSceneView, value: List<OniPixelSceneLayer> ->
        view.setLayers(value)
      }
      Prop("reveal") { view: OniPixelSceneView, value: List<Double> -> view.reveal = value }
      Prop("revealEdge") { view: OniPixelSceneView, value: Double -> view.revealEdge = value }
      Prop("stepMs") { view: OniPixelSceneView, value: Double -> view.stepMs = value }
      Prop("hiddenColor") { view: OniPixelSceneView, value: Int -> view.setHiddenColor(value) }
      Prop("dissolveSteps") { view: OniPixelSceneView, value: Int -> view.dissolveSteps = value }
      Prop("dissolveStepMs") { view: OniPixelSceneView, value: Double ->
        view.dissolveStepMs = value
      }
      Prop("dissolving") { view: OniPixelSceneView, value: Boolean -> view.setDissolving(value) }
    }
  }
}

/**
 * A layered pixel-art scene, scaled without smoothing, which React Native's image views cannot do.
 * It blooms out of a flat colour from the view's centre while its layers settle into place, and
 * later dissolves. Steps follow the clock, so a busy main thread drops steps instead of slowing
 * the scene.
 */
@SuppressLint("ViewConstructor")
class OniPixelSceneView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onRevealEnd by EventDispatcher()
  private val onDissolveEnd by EventDispatcher()

  /** Density-independent pixels per scene pixel. */
  var pixelSize = 3f
  var reveal: List<Double> = emptyList()
  var revealEdge = 0.22
  var stepMs = 83.0
  var dissolveSteps = 4
  var dissolveStepMs = 70.0

  private class Layer(val pixels: IntArray, val width: Int, val height: Int, val drops: List<Int>)

  private val paint = Paint().apply {
    isFilterBitmap = false
    isAntiAlias = false
  }
  private val target = RectF()
  private var layers: List<Layer> = emptyList()
  private var hiddenColor = 0
  private var output: Bitmap? = null
  private var startedAt: Long? = null
  private var dissolveStartedAt: Long? = null
  private var drawnStep = -1
  private var drawnDissolve = -1
  private var revealEnded = false
  private var dissolveEnded = false
  private var ticking = false
  private val ticker = Runnable { tick() }

  init {
    setWillNotDraw(false)
  }

  fun setLayers(value: List<OniPixelSceneLayer>) {
    val options = BitmapFactory.Options().apply { inScaled = false }
    layers = value.mapNotNull { layer ->
      val id = resources.getIdentifier(layer.image, "drawable", context.packageName)
      val bitmap = if (id == 0) null else BitmapFactory.decodeResource(resources, id, options)
      bitmap?.let {
        val pixels = IntArray(it.width * it.height)
        it.getPixels(pixels, 0, it.width, 0, 0, it.width, it.height)
        Layer(pixels, it.width, it.height, layer.drops).also { _ -> it.recycle() }
      }
    }
    start()
  }

  /** `0xRRGGBB`, the colour of everything the reveal has not reached yet. */
  fun setHiddenColor(rgb: Int) {
    hiddenColor = rgb or (0xFF shl 24)
    redraw(force = true)
  }

  fun setDissolving(dissolving: Boolean) {
    if (!dissolving || dissolveStartedAt != null) return
    dissolveStartedAt = SystemClock.uptimeMillis()
    start()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (!dissolveEnded) start()
  }

  override fun onDetachedFromWindow() {
    removeCallbacks(ticker)
    ticking = false
    super.onDetachedFromWindow()
  }

  override fun onSizeChanged(width: Int, height: Int, oldWidth: Int, oldHeight: Int) {
    super.onSizeChanged(width, height, oldWidth, oldHeight)
    if (startedAt == null) start()
    redraw(force = true)
  }

  private fun start() {
    if (!isAttachedToWindow || layers.isEmpty() || !hasSize()) return
    if (startedAt == null) startedAt = SystemClock.uptimeMillis()
    ticking = true
    removeCallbacks(ticker)
    tick()
  }

  private fun tick() {
    redraw(force = false)
    val started = startedAt ?: return
    val now = SystemClock.uptimeMillis()
    if (!revealEnded && ((now - started) / stepMs).toInt() >= reveal.size) {
      revealEnded = true
      onRevealEnd(emptyMap<String, Any>())
    }
    val dissolveStarted = dissolveStartedAt
    if (dissolveStarted != null &&
      ((now - dissolveStarted) / dissolveStepMs).toInt() >= dissolveSteps
    ) {
      ticking = false
      if (!dissolveEnded) {
        dissolveEnded = true
        onDissolveEnd(emptyMap<String, Any>())
      }
    } else if (revealEnded && dissolveStarted == null) {
      // Nothing moves between the reveal and the dissolve.
      ticking = false
    }
    if (ticking) postOnAnimation(ticker)
  }

  private fun hasSize() = width > 0 && height > 0

  /** One redraw's viewport into the layers, and how far the reveal and the dissolve have come. */
  private inner class Frame(
    val columns: Int,
    val rows: Int,
    sky: Layer,
    val step: Int,
    dissolve: Int
  ) {
    val left = sky.width / 2 - columns / 2
    val top = sky.height / 2 - rows / 2
    val shown = if (step < reveal.size) reveal[step] else Double.POSITIVE_INFINITY
    val gone = dissolve.toDouble() / max(1, dissolveSteps)
    val reach = hypot(columns / 2.0, rows / 2.0)
  }

  private fun layerPixelAt(sceneX: Int, sceneY: Int, step: Int): Int {
    for (index in layers.indices.reversed()) {
      val layer = layers[index]
      val column = sceneX.coerceIn(0, layer.width - 1)
      val row = (sceneY - layer.drops.getOrElse(step) { 0 }).coerceIn(0, layer.height - 1)
      val pixel = layer.pixels[row * layer.width + column]
      if (pixel ushr 24 != 0) return pixel
    }
    return 0
  }

  private fun pixelAt(x: Int, y: Int, frame: Frame): Int {
    val sceneX = frame.left + x
    val sceneY = frame.top + y
    // The reveal and the dissolve step in 2-px cells, the size of the mark's own cells.
    val threshold = BAYER[((sceneY shr 1) and 3) * 4 + ((sceneX shr 1) and 3)]
    val edge = (threshold - 0.5) * revealEdge
    return when {
      threshold < frame.gone -> 0
      distance(x, y, frame) + edge >= frame.shown -> hiddenColor
      else -> layerPixelAt(sceneX, sceneY, frame.step)
    }
  }

  private fun distance(x: Int, y: Int, frame: Frame) =
    hypot((x - frame.columns / 2).toDouble(), (y - frame.rows / 2).toDouble()) / frame.reach

  private fun redraw(force: Boolean) {
    val started = startedAt
    val sky = layers.firstOrNull()
    if (started == null || sky == null || !hasSize()) return
    val now = SystemClock.uptimeMillis()
    val step = min(((now - started) / stepMs).toInt(), reveal.size)
    val dissolve =
      dissolveStartedAt?.let { min(((now - it) / dissolveStepMs).toInt() + 1, dissolveSteps) } ?: 0
    if (!force && step == drawnStep && dissolve == drawnDissolve) return
    drawnStep = step
    drawnDissolve = dissolve

    val scenePixel = pixelSize * resources.displayMetrics.density
    // An even viewport keeps the scene's centre on the view's centre, where the caller draws on top.
    val columns = 2 * ceil(width / scenePixel / 2).toInt()
    val rows = 2 * ceil(height / scenePixel / 2).toInt()
    val frame = Frame(columns, rows, sky, step, dissolve)
    val pixels = IntArray(columns * rows) { pixelAt(it % columns, it / columns, frame) }

    val bitmap = output?.takeIf { it.width == columns && it.height == rows }
      ?: Bitmap.createBitmap(columns, rows, Bitmap.Config.ARGB_8888).also {
        output?.recycle()
        output = it
      }
    bitmap.setPixels(pixels, 0, columns, 0, 0, columns, rows)
    val sceneWidth = columns * scenePixel
    val sceneHeight = rows * scenePixel
    val x = ((width - sceneWidth) / 2).roundToInt().toFloat()
    val y = ((height - sceneHeight) / 2).roundToInt().toFloat()
    target.set(x, y, x + sceneWidth, y + sceneHeight)
    invalidate()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    output?.let { canvas.drawBitmap(it, null, target, paint) }
  }

  private companion object {
    // Thresholds of the 4×4 ordered dither, in (0, 1).
    val BAYER = intArrayOf(0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5)
      .map { (it + 0.5) / 16 }
      .toDoubleArray()
  }
}
