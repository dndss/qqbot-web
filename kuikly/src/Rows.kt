package workbench

import kotlinx.browser.document
import org.w3c.dom.Element
import org.w3c.dom.HTMLElement
import org.w3c.dom.HTMLImageElement

private fun element(tag: String, style: String, text: String? = null): HTMLElement {
    val node = document.createElement(tag) as HTMLElement
    node.className = style
    if (text != null) node.textContent = text
    return node
}

private val hues = intArrayOf(209, 174, 218, 281, 13, 196, 234, 343, 161, 32, 263, 201)

// The profile arrives asynchronously. Replace only the pictures, so a status
// update leaves the scroll position, draft and active media players intact.
internal object BotAvatar {
    private const val fallback = "/favicon.svg"
    private var current: String? = null

    fun update(url: String?) {
        val source = url ?: fallback
        if (source == current) return
        current = source
        val hosts = document.querySelectorAll("[data-bot-avatar]")
        for (i in 0 until hosts.length) render(hosts.item(i) as Element)
    }

    fun render(host: Element) {
        val image = document.createElement("img") as HTMLImageElement
        image.alt = ""
        image.setAttribute("referrerpolicy", "no-referrer")
        image.addEventListener("error", {
            if (image.parentNode == host && image.getAttribute("src") != fallback) image.src = fallback
        })
        host.textContent = ""
        host.appendChild(image)
        image.src = current ?: fallback
    }
}

internal fun avatar(node: HTMLElement, name: String?, url: String?) {
    val title = name?.takeIf { it.isNotBlank() } ?: "Q"
    fun fallback() {
        val initial: String = js("String").fromCodePoint(title.asDynamic().codePointAt(0))
        node.textContent = initial.uppercase()
        node.style.setProperty("--avatar-hue", hues[(title.hashCode() and Int.MAX_VALUE) % hues.size].toString())
    }
    node.textContent = ""
    if (url.isNullOrEmpty()) {
        fallback()
        return
    }
    val image = document.createElement("img") as HTMLImageElement
    image.alt = title + "头像"
    image.setAttribute("referrerpolicy", "no-referrer")
    image.addEventListener("error", { if (image.parentNode == node) fallback() })
    node.appendChild(image)
    image.src = url
}

// Use a semantic button inside the Kuikly row so Tab, Enter and screen readers
// use exactly the same selection path as a touch or pointer click.
internal fun renderRoom(host: Element, data: dynamic) {
    val button = element("button", "conversation-item")
    button.setAttribute("type", "button")
    button.setAttribute("data-room", data.id)
    if (data.current == true) {
        button.classList.add("active")
        button.setAttribute("aria-current", "true")
    }
    val icon = element("span", "conversation-avatar " + data.type)
    avatar(icon, data.title, data.avatar)
    button.appendChild(icon)
    val content = element("span", "conversation-content")
    val top = element("span", "conversation-top")
    top.appendChild(element("strong", "", data.title))
    top.appendChild(element("time", "", data.time))
    content.appendChild(top)
    content.appendChild(element("span", "conversation-preview", data.preview))
    button.appendChild(content)
    if (data.unread > 0) {
        button.classList.add("has-unread")
        button.appendChild(element("span", "unread-badge", if (data.unread > 99) "99+" else data.unread.toString()))
    }
    host.textContent = ""
    host.appendChild(button)
}

// Rich text, reference navigation, and reusable audio players are hydrated
// by the existing browser adapters after the row is created.
internal fun messageRow(message: dynamic, badges: Array<String>, labels: dynamic, time: String, highlight: Boolean): dynamic {
    val row = element("div", "message-row " + message.direction)
    if (highlight) row.classList.add("message-highlighted")
    row.setAttribute("data-message-id", message.id)
    val more = element("button", "message-more-button", "…")
    more.setAttribute("type", "button")
    more.setAttribute("aria-label", "操作 " + message.senderName + " 的消息")
    more.title = "消息操作"
    val parts = js("({})")
    parts.row = row
    parts.moreButton = more
    if (message.parts != null && message.parts[0]?.type == "nudge" && message.status != "recalled") {
        row.classList.add("message-nudge")
        row.appendChild(element("time", "", time))
        row.appendChild(element("span", "message-nudge-text", message.content))
        row.appendChild(more)
        parts.nudge = true
        return parts
    }
    val icon = element("span", "message-avatar")
    if (message.direction == "outgoing") {
        icon.setAttribute("aria-label", "机器人")
        icon.setAttribute("data-bot-avatar", "")
        BotAvatar.render(icon)
    } else avatar(icon, message.senderName, message.avatarUrl)
    val stack = element("div", "message-stack")
    val meta = element("div", "message-meta")
    meta.appendChild(element("span", "message-sender", message.senderName))
    for (badge in badges) meta.appendChild(element("span", "sender-badge " + badge, labels[badge]))
    meta.appendChild(element("time", "", time))
    meta.appendChild(more)
    stack.appendChild(meta)
    row.appendChild(icon)
    row.appendChild(stack)
    parts.avatar = icon
    parts.stack = stack
    parts.bubble = element("div", "message-bubble")
    return parts
}
