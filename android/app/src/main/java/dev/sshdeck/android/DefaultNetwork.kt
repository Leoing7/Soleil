package dev.sshdeck.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler

/** Observe the default route in the SSH process, including while the Activity is hidden. */
internal class DefaultNetwork(context: Context, private val main: Handler, private val changed: (String, Boolean) -> Unit) {
    private val manager = context.getSystemService(ConnectivityManager::class.java)
    private data class State(val network: Network?, val transport: String)
    private var last: State? = null
    private var watching = false
    private val refresh = Runnable { readDefault() }
    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = refreshSoon()
        override fun onLost(network: Network) = refreshSoon()
        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) = refreshSoon()
    }

    fun start() {
        try {
            manager.registerDefaultNetworkCallback(callback)
            watching = true
            readDefault()
        } catch (_: SecurityException) {
            // SSH's own keepalive and reconnect remain available without platform notifications.
        }
    }

    fun stop() {
        if (!watching) return
        watching = false
        main.removeCallbacks(refresh)
        manager.unregisterNetworkCallback(callback)
    }

    private fun refreshSoon() {
        // Read on the main thread after the framework has applied the handover. Late callbacks
        // about a previous network therefore cannot mark the new default route as offline.
        main.removeCallbacks(refresh)
        main.postDelayed(refresh, 250)
    }

    private fun readDefault() {
        if (!watching) return
        val network = manager.activeNetwork
        val capabilities = network?.let(manager::getNetworkCapabilities)
        val transport = when {
            network == null -> "offline"
            capabilities?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true -> "vpn"
            capabilities?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true -> "wifi"
            capabilities?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true -> "cellular"
            capabilities?.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) == true -> "ethernet"
            else -> "other"
        }
        val state = State(network, transport)
        if (state != last) {
            last = state
            changed(transport, network != null)
        }
    }
}
