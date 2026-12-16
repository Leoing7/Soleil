package dev.sshdeck.android

import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import org.json.JSONObject
import java.io.BufferedWriter
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/** The reader and writer are independent so waiting for an RPC never blocks the UI. */
internal class CoreSocket(
    path: String,
    token: String,
    private val onReady: (JSONObject) -> Unit,
    private val onMessage: (JSONObject) -> Unit,
    private val onFailure: () -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val writer = Executors.newSingleThreadExecutor()
    @Volatile private var stream: BufferedWriter? = null
    @Volatile private var socket: LocalSocket? = null
    private val callbacks = mutableMapOf<Int, (JSONObject) -> Unit>()
    private var nextId = 1

    init {
        Thread({
            try {
                connect(path).use { link ->
                    socket = link
                    val output = link.outputStream.bufferedWriter(Charsets.UTF_8)
                    output.write(JSONObject().put("id", 0).put("method", "hello")
                        .put("params", JSONObject().put("token", token)).toString() + "\n")
                    output.flush()
                    val input = link.inputStream.bufferedReader(Charsets.UTF_8)
                    val hello = JSONObject(input.readLine() ?: throw IOException("No hello"))
                    check(hello.getInt("id") == 0)
                    val info = hello.getJSONObject("result")
                    stream = output
                    main.post { onReady(info) }
                    while (true) {
                        val line = input.readLine() ?: break
                        val message = JSONObject(line)
                        main.post {
                            if (message.has("event")) onMessage(message)
                            else callbacks.remove(message.optInt("id"))?.invoke(message)
                        }
                    }
                }
            } catch (_: Exception) {
                // Wire payloads may contain credentials. Report a fixed failure message.
            } finally {
                stream = null
                writer.shutdown()
                main.post {
                    val waiting = callbacks.values.toList()
                    callbacks.clear()
                    onFailure()
                    waiting.forEach { it(errorReply("本地核心连接已断开")) }
                }
            }
        }, "sshdeck-core-read").start()
    }

    private fun connect(path: String): LocalSocket {
        val deadline = SystemClock.elapsedRealtime() + 20_000
        do {
            val link = LocalSocket()
            try {
                link.connect(LocalSocketAddress(path, LocalSocketAddress.Namespace.FILESYSTEM))
                return link
            } catch (_: IOException) {
                link.close()
                Thread.sleep(25)
            }
        } while (SystemClock.elapsedRealtime() < deadline)
        throw IOException("Core socket did not start")
    }

    fun call(method: String, params: JSONObject, callback: ((JSONObject) -> Unit)? = null) {
        val output = stream
        if (output == null) {
            callback?.invoke(errorReply("本地核心未就绪"))
            return
        }
        val id = if (callback == null) -1 else nextId++
        if (callback != null) callbacks[id] = callback
        val line = JSONObject().put("id", id).put("method", method).put("params", params).toString()
        try {
            writer.execute {
                try { output.write(line); output.newLine(); output.flush() }
                catch (_: IOException) { runCatching { socket?.close() } }
            }
        } catch (_: RejectedExecutionException) {
            callbacks.remove(id)?.invoke(errorReply("本地核心连接已断开"))
        }
    }
}

internal fun errorReply(message: String): JSONObject =
    JSONObject().put("error", JSONObject().put("message", message))
