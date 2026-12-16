package dev.sshdeck.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.pm.PackageManager
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.Image
import android.media.ImageReader
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.util.Size
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import kotlin.math.abs
import kotlin.math.max

// This one-shot request stays in-process. The Activity result only signals completion.
internal class QrScanRequest(val code: Int) {
    var active = true
        private set
    var ownsForeground = false
    var returning = false
        private set
    var returnedToCaller = false
        private set
    var uri: PairUri? = null
        private set
    var error: String? = null
        private set

    fun finishScan(uri: PairUri?, error: String?) {
        this.uri = uri
        this.error = error
        returning = true
    }

    fun acknowledgeReturn() {
        if (!returning) return
        returnedToCaller = true
        ownsForeground = false
    }

    fun clear() {
        active = false
        ownsForeground = false
        returning = false
        returnedToCaller = false
        uri = null
        error = null
    }
}

class QrScanActivity : Activity(), TextureView.SurfaceTextureListener {
    private data class CameraSpec(
        val id: String,
        val yuv: Size,
        val preview: Size,
        val sensorOrientation: Int,
        val continuousFocus: Boolean,
    )

    private val main = Handler(Looper.getMainLooper())
    private val decodeThread = HandlerThread("sshdeck-qr-decode")
    private val frameAccess = Any()
    private lateinit var decodeHandler: Handler
    private lateinit var texture: TextureView
    private lateinit var status: TextView
    private var request: QrScanRequest? = null
    private var resumed = false
    private var heldForeground = false
    private var requestingPermission = false
    private var cameraSpec: CameraSpec? = null
    private var reader: ImageReader? = null
    private var preview: Surface? = null
    private var camera: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private val accessCheck = object : Runnable {
        override fun run() {
            if (!resumed || isFinishing) return
            if (!authorized()) interruptScan()
            else main.postDelayed(this, 250)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        request = takeRequest()
        if (savedInstanceState != null || !authorized()) {
            finish()
            return
        }

        decodeThread.start()
        decodeHandler = Handler(decodeThread.looper)
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            fitsSystemWindows = true
        }
        status = TextView(this).apply {
            text = "请对准电脑上的配对二维码"
            gravity = Gravity.CENTER
            minHeight = (48 * resources.displayMetrics.density).toInt()
        }
        texture = TextureView(this).apply { surfaceTextureListener = this@QrScanActivity }
        layout.addView(status, LinearLayout.LayoutParams(-1, -2))
        layout.addView(texture, LinearLayout.LayoutParams(-1, 0, 1f))
        layout.addView(Button(this).apply {
            text = "取消"
            setOnClickListener { complete() }
        }, LinearLayout.LayoutParams(-1, -2))
        setContentView(layout)
    }

    override fun onResume() {
        super.onResume()
        if (isFinishing) return
        if (!authorized()) {
            interruptScan()
            return
        }
        request?.ownsForeground = true
        heldForeground = true
        resumed = true
        main.post(accessCheck)
        try {
            val manager = getSystemService(CameraManager::class.java)
            val spec = cameraSpec ?: selectCamera(manager)
            if (spec == null) {
                complete(error = "设备没有可用相机，请使用「粘贴配对链接导入」")
                return
            }
            cameraSpec = spec
            if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                startCamera()
            } else if (!requestingPermission) {
                requestingPermission = true
                requestPermissions(arrayOf(Manifest.permission.CAMERA), PERMISSION)
            }
        } catch (_: CameraAccessException) {
            cameraFailed()
        } catch (_: RuntimeException) {
            cameraFailed()
        }
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, grants: IntArray) {
        super.onRequestPermissionsResult(code, permissions, grants)
        if (code != PERMISSION || isFinishing) return
        requestingPermission = false
        if (grants.firstOrNull() != PackageManager.PERMISSION_GRANTED) {
            complete(error = "未获相机权限，请使用「粘贴配对链接导入」")
        } else {
            startCamera()
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) startCamera() else closeCamera()
    }

    override fun onPause() {
        resumed = false
        main.removeCallbacks(accessCheck)
        closeCamera()
        if (request?.returning != true && !requestingPermission) interruptScan()
        super.onPause()
    }

    override fun onStop() {
        val operation = request
        // The resumed caller takes back foreground ownership during an internal return.
        if (operation?.active == true && !operation.returnedToCaller) interruptScan()
        super.onStop()
    }

    override fun onDestroy() {
        closeCamera()
        if (decodeThread.isAlive) decodeThread.quitSafely()
        request = null
        super.onDestroy()
    }

    @Deprecated("Scanner uses the Activity back action")
    override fun onBackPressed() = complete()

    private fun authorized() = request?.active == true && !AppAccess.locked(this)

    private fun canScan() = resumed && hasWindowFocus() && !isFinishing && authorized()

    private fun interruptScan() {
        val operation = request
        if (heldForeground) {
            AppAccess.leave()
            heldForeground = false
        }
        operation?.clear()
        finish()
    }

    private fun complete(uri: PairUri? = null, error: String? = null) {
        if (isFinishing) return
        if (!authorized()) {
            interruptScan()
            return
        }
        request?.finishScan(uri, error)
        closeCamera()
        setResult(RESULT_OK)
        finish()
    }

    private fun cameraFailed() = complete(error = "无法使用相机，请使用「粘贴配对链接导入」")

    private fun selectCamera(manager: CameraManager): CameraSpec? {
        val choices = manager.cameraIdList.map { it to manager.getCameraCharacteristics(it) }
            .sortedBy { (_, info) -> info.get(CameraCharacteristics.LENS_FACING) != CameraCharacteristics.LENS_FACING_BACK }
        for ((id, info) in choices) {
            val streams = info.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: continue
            val yuv = streams.getOutputSizes(ImageFormat.YUV_420_888).orEmpty()
                .filter(::isPreviewSize).maxByOrNull { it.width * it.height } ?: continue
            val previewSize = streams.getOutputSizes(SurfaceTexture::class.java).orEmpty()
                .filter(::isPreviewSize).minWithOrNull(compareBy<Size> {
                    abs(it.width.toFloat() / it.height - yuv.width.toFloat() / yuv.height)
                }.thenByDescending { it.width * it.height }) ?: continue
            val focus = info.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)
                ?.contains(CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE) == true
            return CameraSpec(id, yuv, previewSize, info.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0, focus)
        }
        return null
    }

    private fun isPreviewSize(size: Size) = max(size.width, size.height) <= 1280 &&
        minOf(size.width, size.height) <= 960

    @SuppressLint("MissingPermission")
    private fun startCamera() {
        val spec = cameraSpec ?: return
        if (!canScan() || reader != null ||
            checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return
        val surface = texture.surfaceTexture ?: return
        try {
            surface.setDefaultBufferSize(spec.preview.width, spec.preview.height)
            updatePreview(spec, texture.width, texture.height)
            val viewfinder = Surface(surface).also { preview = it }
            val frames = ImageReader.newInstance(spec.yuv.width, spec.yuv.height, ImageFormat.YUV_420_888, 2)
                .also { reader = it }
            listenForFrames(frames, spec.yuv)
            getSystemService(CameraManager::class.java).openCamera(spec.id, object : CameraDevice.StateCallback() {
                override fun onOpened(device: CameraDevice) {
                    if (reader !== frames || !canScan()) {
                        device.close()
                        return
                    }
                    camera = device
                    openSession(device, viewfinder, frames, spec.continuousFocus)
                }

                override fun onDisconnected(device: CameraDevice) {
                    device.close()
                    if (reader === frames && canScan()) cameraFailed()
                }

                override fun onError(device: CameraDevice, error: Int) = onDisconnected(device)
            }, main)
        } catch (_: CameraAccessException) {
            cameraFailed()
        } catch (_: RuntimeException) {
            cameraFailed()
        }
    }

    @Suppress("DEPRECATION")
    private fun openSession(device: CameraDevice, viewfinder: Surface, frames: ImageReader, focus: Boolean) {
        try {
            device.createCaptureSession(listOf(viewfinder, frames.surface), object : CameraCaptureSession.StateCallback() {
                override fun onConfigured(configured: CameraCaptureSession) {
                    if (reader !== frames || !canScan()) {
                        configured.close()
                        return
                    }
                    session = configured
                    try {
                        val capture = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                            addTarget(viewfinder)
                            addTarget(frames.surface)
                            if (focus) set(CaptureRequest.CONTROL_AF_MODE,
                                CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                        }
                        configured.setRepeatingRequest(capture.build(), null, main)
                    } catch (_: CameraAccessException) {
                        cameraFailed()
                    } catch (_: RuntimeException) {
                        cameraFailed()
                    }
                }

                override fun onConfigureFailed(configured: CameraCaptureSession) {
                    configured.close()
                    if (reader === frames && canScan()) cameraFailed()
                }
            }, main)
        } catch (_: CameraAccessException) {
            cameraFailed()
        } catch (_: RuntimeException) {
            cameraFailed()
        }
    }

    private fun closeCamera() {
        val frames = reader
        reader = null
        session?.close()
        session = null
        camera?.close()
        camera = null
        if (frames != null) synchronized(frameAccess) { frames.close() }
        preview?.release()
        preview = null
    }

    private fun listenForFrames(frames: ImageReader, size: Size) {
        val luminance = ByteArray(size.width * size.height)
        val qr = PairQrDecoder()
        var nextDecode = 0L
        frames.setOnImageAvailableListener({ source ->
            val now = SystemClock.elapsedRealtime()
            val y = try {
                // Closing the reader invalidates every acquired image and its plane buffers.
                synchronized(frameAccess) {
                    source.acquireLatestImage()?.use { image ->
                        if (now < nextDecode) return@use null
                        nextDecode = now + 150
                        luminanceSource(image, luminance)
                    }
                }
            } catch (_: RuntimeException) { null } ?: return@setOnImageAvailableListener
            val parsed = try {
                qr.decode(y)
            } catch (_: ReaderException) {
                return@setOnImageAvailableListener
            } catch (_: RuntimeException) {
                return@setOnImageAvailableListener
            }
            main.post {
                if (reader !== frames || !canScan()) return@post
                if (parsed == null) status.text = "无效的配对二维码，请对准电脑上的配对二维码"
                else complete(parsed)
            }
        }, decodeHandler)
    }

    private fun luminanceSource(image: Image, data: ByteArray): PlanarYUVLuminanceSource {
        val plane = image.planes[0]
        val buffer = plane.buffer
        val offset = buffer.position()
        for (row in 0 until image.height) {
            buffer.position(offset + row * plane.rowStride)
            buffer.get(data, row * image.width, image.width)
        }
        return PlanarYUVLuminanceSource(data, image.width, image.height, 0, 0, image.width, image.height, false)
    }

    @Suppress("DEPRECATION")
    private fun updatePreview(spec: CameraSpec, width: Int, height: Int) {
        if (width == 0 || height == 0) return
        val rotation = windowManager.defaultDisplay.rotation
        val turns = spec.sensorOrientation / 90
        val nativeWidth = if (turns % 2 == 0) spec.preview.width else spec.preview.height
        val nativeHeight = if (turns % 2 == 0) spec.preview.height else spec.preview.width
        val rotated = rotation == Surface.ROTATION_90 || rotation == Surface.ROTATION_270
        val scale = if (rotated) max(width.toFloat() / nativeHeight, height.toFloat() / nativeWidth)
            else max(width.toFloat() / nativeWidth, height.toFloat() / nativeHeight)
        val cx = width / 2f
        val cy = height / 2f
        texture.setTransform(Matrix().apply {
            setScale(nativeWidth * scale / width, nativeHeight * scale / height, cx, cy)
            postRotate(-90f * rotation, cx, cy)
        })
    }

    override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) = startCamera()
    override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
        cameraSpec?.let { updatePreview(it, width, height) }
    }

    override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
        closeCamera()
        return true
    }

    override fun onSurfaceTextureUpdated(surface: SurfaceTexture) = Unit

    companion object {
        private const val PERMISSION = 1
        private var pending: QrScanRequest? = null

        internal fun queue(request: QrScanRequest) { pending = request }
        internal fun unqueue(request: QrScanRequest) { if (pending === request) pending = null }

        private fun takeRequest(): QrScanRequest? = pending.also { pending = null }
    }
}
