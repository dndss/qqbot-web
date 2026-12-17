package workbench

import com.tencent.kuikly.core.manager.BridgeManager
import com.tencent.kuikly.core.nvi.registerCallNative
import com.tencent.kuikly.core.render.web.IKuiklyRenderExport
import com.tencent.kuikly.core.render.web.expand.KuiklyRenderViewDelegatorDelegate
import com.tencent.kuikly.core.render.web.export.IKuiklyRenderViewExport
import com.tencent.kuikly.core.render.web.export.IKuiklyRenderViewPropExternalHandler
import com.tencent.kuikly.core.render.web.processor.KuiklyProcessor
import com.tencent.kuikly.core.render.web.runtime.web.expand.KuiklyRenderViewDelegator
import kotlinx.browser.document
import kotlinx.browser.window
import kotlin.js.Promise

// Native browser controls keep their selection, file handles and media players
// when a Kuikly pane changes size or moves between compact and wide layouts.
private object WebControls : IKuiklyRenderViewPropExternalHandler {
    override fun setViewExternalProp(renderViewExport: IKuiklyRenderViewExport, propKey: String, propValue: Any): Boolean {
        val host = renderViewExport.ele
        when (propKey) {
            "control" -> {
                val control = requireNotNull(document.getElementById(propValue.toString()))
                if (control.parentNode != host) host.appendChild(control)
            }
            "navigation" -> {
                host.setAttribute("role", "navigation")
                host.setAttribute("aria-label", propValue.toString())
            }
            "room" -> renderRoom(host, JSON.parse(propValue.toString()))
            else -> return false
        }
        return true
    }

    override fun resetViewExternalProp(renderViewExport: IKuiklyRenderViewExport, propKey: String) = false
}

private object Host : KuiklyRenderViewDelegatorDelegate {
    override fun registerViewExternalPropHandler(kuiklyRenderExport: IKuiklyRenderExport) {
        kuiklyRenderExport.viewPropExternalHandlerExport(WebControls)
    }
}

fun main() {
    // Bind the public JS bridge in the same bundle instead of loading a second
    // Kotlin runtime for the H5 host.
    val web = window.asDynamic()
    web.com = js("({tencent:{kuikly:{core:{nvi:{}}}}})")
    web.com.tencent.kuikly.core.nvi.registerCallNative = ::registerCallNative
    web.callKotlinMethod = BridgeManager::callKotlinMethod
    web.nativeLog = { message: String -> console.log(message) }
    BridgeManager.init(false)
    web.qqWorkbenchReady = Promise<dynamic> { resolve, _ ->
        BridgeManager.registerPageRouter("Workbench") { Workbench(resolve) }
    }
    KuiklyProcessor.preventDefaultDragAndSelect = false
    KuiklyProcessor.preventDefaultContextMenu = false
    KuiklyProcessor.autoUpdateRootViewSizeOnResize = true
    val renderer = KuiklyRenderViewDelegator(Host)
    val root = requireNotNull(document.getElementById("app-shell"))
    renderer.onAttach("app-shell", "Workbench", emptyMap(), root.clientWidth to root.clientHeight)
    document.addEventListener("visibilitychange", {
        if (document.asDynamic().hidden == true) renderer.onPause() else renderer.onResume()
    })
}
