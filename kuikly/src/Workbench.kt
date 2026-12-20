package workbench

import com.tencent.kuikly.core.base.ViewBuilder
import com.tencent.kuikly.core.base.PagerScope
import com.tencent.kuikly.core.directives.vfor
import com.tencent.kuikly.core.pager.Pager
import com.tencent.kuikly.core.reactive.handler.observable
import com.tencent.kuikly.core.reactive.handler.observableList
import com.tencent.kuikly.core.views.View

private class RoomSlot(page: PagerScope, initial: String) {
    var value by page.observable(initial)
}

/** One page, with persistent browser controls across resizes and history navigation. */
class Workbench(private val ready: (dynamic) -> Unit) : Pager() {
    private var chat by observable(false)
    private var details by observable(false)
    private val rooms by observableList<RoomSlot>()
    private var empty by observable(true)

    private val screen get() = pageData.pageViewWidth
    private val phone get() = screen <= 760f
    private val rail get() = if (phone) 0f else 64f
    private val inbox get() = if (phone) screen else (screen * .225f).coerceIn(264f, 338f)
    private val navHeight get() = if (phone && !chat) 60f else 0f
    private val headerHeight get() = if (phone) 154f else 136f
    private val info get() = when {
        screen <= 1100f -> screen
        else -> (screen * .21f).coerceIn(248f, 320f)
    }

    override fun body(): ViewBuilder = {
        val page = this@Workbench
        View {
            attr {
                absolutePosition(top = if (page.phone) page.pageData.pageViewHeight - page.navHeight else 0f,
                    left = 0f, bottom = 0f)
                width(if (page.phone) page.screen else page.rail)
                setProp("cssClass", if (page.phone && page.chat) "offstage" else "rail-pane")
                setProp("control", "navigation")
            }
        }
        View {
            attr {
                absolutePosition(0f, page.rail, page.navHeight)
                width(page.inbox)
                setProp("cssClass", if (page.phone && page.chat) "offstage" else "sidebar")
            }
            View {
                attr {
                    absolutePosition(top = 0f, left = 0f, right = 0f)
                    height(page.headerHeight)
                    setProp("control", "inbox-header")
                }
            }
            View {
                attr {
                    absolutePosition(page.headerHeight, 0f, 0f, 0f)
                    setProp("cssClass", if (page.empty) "offstage conversation-list" else "conversation-list")
                    setProp("navigation", "会话列表")
                }
                vfor({ page.rooms }) { room ->
                    View {
                        attr {
                            height(if (page.phone) 76f else 72f)
                            width(page.inbox)
                            setProp("room", room.value)
                        }
                    }
                }
            }
            View {
                attr {
                    absolutePosition(page.headerHeight, 0f, 0f, 0f)
                    setProp("cssClass", if (page.empty) "inbox-placeholder" else "offstage")
                    setProp("control", "list-empty")
                }
            }
        }
        View {
            attr {
                val right = if (page.details && page.screen > 1100f) page.info else 0f
                absolutePosition(0f, if (page.phone) 0f else page.rail + page.inbox, 0f, right)
                setProp("cssClass", if (page.phone && !page.chat) "offstage" else "chat-pane")
                setProp("control", "chat-panel")
            }
        }
        View {
            attr {
                absolutePosition(top = 0f, right = 0f, bottom = 0f)
                width(page.info)
                setProp("cssClass", if (page.details) "info-pane" else "offstage")
                setProp("control", "detail-panel")
            }
        }
    }

    override fun onFirstFramePaint() {
        super.onFirstFramePaint()
        val api = js("({})")
        api.layout = { showChat: Boolean, showDetails: Boolean ->
            chat = showChat
            details = showDetails
            onLayoutView()
            syncFlushUI()
        }
        api.inbox = { open: (String) -> Unit, time: (Double) -> String -> Inbox(this, open, time)::update }
        api.avatar = ::avatar
        api.botAvatar = BotAvatar::update
        api.message = ::messageRow
        ready(api)
    }

    internal fun displayRooms(rows: List<String>) {
        // The H5 renderer positions Views absolutely. Inserting a View between
        // existing rows can put it last in the browser's Tab order. Reuse the
        // visible positions, appending and trimming only at the end.
        while (rooms.size > rows.size) rooms.removeAt(rooms.lastIndex)
        for (i in rooms.indices) rooms[i].value = rows[i]
        if (rooms.size < rows.size) rooms.addAll(rows.drop(rooms.size).map { RoomSlot(this, it) })
        empty = rows.isEmpty()
        onLayoutView()
        syncFlushUI()
    }
}
