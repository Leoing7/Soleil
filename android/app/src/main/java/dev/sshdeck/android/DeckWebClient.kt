package dev.sshdeck.android

import android.content.Context
import android.net.Uri
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream

internal class DeckWebClient(
    context: Context,
    private val pageLoaded: (WebView) -> Unit,
    private val rendererLost: () -> Unit,
) : WebViewClient() {
    private val assets = WebViewAssetLoader.Builder()
        .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context))
        .build()

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
        !request.isForMainFrame || request.url.toString() != PAGE

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
        val url = request.url
        if (request.method == "GET" && url.scheme == "https" && url.encodedAuthority == HOST &&
            url.encodedQuery == null && url.encodedPath?.matches(assetPath) == true &&
            (!request.isForMainFrame || url.toString() == PAGE)
        ) {
            assets.shouldInterceptRequest(url)?.let { return it }
        }
        return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(),
            ByteArrayInputStream(byteArrayOf()))
    }

    override fun onPageFinished(view: WebView, url: String) {
        if (url == PAGE) pageLoaded(view)
    }

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        rendererLost()
        return true
    }

    companion object {
        private const val HOST = "appassets.androidplatform.net"
        val ORIGIN: Uri = Uri.parse("https://$HOST")
        const val PAGE = "https://$HOST/assets/web/index.html"
        private val assetPath = Regex("""/assets/web/[a-z0-9-]+\.(?:html|css|js)""")
    }
}
