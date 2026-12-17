package workbench

import kotlinx.browser.document
import org.w3c.dom.Element
import org.w3c.dom.HTMLElement
import org.w3c.dom.HTMLInputElement
import kotlin.js.json

/** Only the fields of the Web server's conversation summary used by this page. */
internal external interface Conversation {
    val id: String
    val type: String
    val title: String
    val subtitle: String
    val lastMessage: String
    val avatarUrl: String?
    val unread: Int
    val updatedAt: Double
}

private fun control(id: String) = requireNotNull(document.getElementById(id)) as HTMLElement

internal class Inbox(
    private val page: Workbench,
    open: (String) -> Unit,
    private val formatTime: (Double) -> String
) {
    private val list = requireNotNull(document.querySelector(".conversation-list"))
    private val search = control("search-input") as HTMLInputElement
    private val filters = control("conversation-filters").querySelectorAll("button[data-filter]")
    private var contacts = false
    private var filter = "all"
    private var items = emptyArray<Conversation>()
    private var selected: String? = null

    init {
        list.addEventListener("click", { event ->
            val button = (event.target as? Element)?.closest("button[data-room]")
            button?.getAttribute("data-room")?.let(open)
        })
        control("messages-tab").addEventListener("click", { switchDirectory(false) })
        control("contacts-tab").addEventListener("click", { switchDirectory(true) })
        search.addEventListener("input", { applyFilter(filter) })
        for (i in 0 until filters.length) {
            val button = filters.item(i) as HTMLElement
            button.addEventListener("click", { applyFilter(requireNotNull(button.getAttribute("data-filter"))) })
        }
    }

    private fun switchDirectory(showContacts: Boolean) {
        contacts = showContacts
        control("messages-tab").setAttribute("aria-pressed", (!contacts).toString())
        control("contacts-tab").setAttribute("aria-pressed", contacts.toString())
        search.placeholder = if (contacts) "搜索联系人和群聊" else "搜索会话"
        search.value = ""
        applyFilter("all")
    }

    private fun applyFilter(value: String) {
        filter = value
        for (i in 0 until filters.length) {
            val button = filters.item(i) as HTMLElement
            val type = button.getAttribute("data-filter")
            button.hidden = contacts && type == "unread"
            button.setAttribute("aria-pressed", (filter == type).toString())
        }
        list.scrollTop = 0.0
        render()
    }

    fun update(conversations: Array<Conversation>, selectedId: String?) {
        items = conversations
        selected = selectedId
        val count = items.sumOf { it.unread }
        for (id in listOf("unread-filter-count", "total-unread")) {
            val badge = control(id)
            badge.textContent = if (count > 99) "99+" else count.toString()
            badge.classList.toggle("hidden", count == 0)
        }
        render()
    }

    private fun render() {
        val query = search.value.trim()
        val matches = items.filter { room ->
            val include = filter == "all" || room.type == filter || (filter == "unread" && room.unread > 0)
            val text = "${room.title} ${room.subtitle} ${if (contacts) "" else room.lastMessage}"
            include && text.contains(query, ignoreCase = true)
        }
        val ordered = if (contacts) matches.sortedWith { a, b ->
            a.title.asDynamic().localeCompare(b.title, "zh-CN") as Int
        } else matches
        if (ordered.isEmpty()) {
            val searching = query.isNotEmpty() || filter != "all"
            control("empty-list-title").textContent = when {
                searching -> "没有匹配结果"
                contacts -> "暂无联系人"
                else -> "暂无会话"
            }
            control("empty-list-hint").textContent = if (searching) "试试其他关键词或筛选条件" else "收到消息后会自动出现"
            control("list-empty").classList.toggle("searching", searching)
        }
        page.displayRooms(ordered.map { room ->
            JSON.stringify(json(
                "id" to room.id, "title" to room.title, "type" to room.type,
                "avatar" to room.avatarUrl, "current" to (room.id == selected),
                "preview" to (if (contacts) room.subtitle else room.lastMessage),
                "time" to (if (contacts) "" else formatTime(room.updatedAt)),
                "unread" to (if (contacts) 0 else room.unread)
            ))
        })
    }
}
