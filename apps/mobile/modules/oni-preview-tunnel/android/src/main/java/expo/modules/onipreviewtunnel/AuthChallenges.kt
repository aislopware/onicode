package expo.modules.onipreviewtunnel

import java.util.UUID

internal data class AuthCredentials(val username: String, val password: String)

/**
 * A page's HTTP auth challenges waiting for the user, one ask per page, host and realm. A null
 * answer cancels. Whatever is left is cancelled once a newer page is requested and when the WebView
 * goes, so no load waits on an answer that can't come. Main thread only.
 */
internal class AuthChallenges {
  private class Ask(val requestId: String, val page: Int, val host: String, val realm: String) {
    val answers = mutableListOf<(AuthCredentials?) -> Unit>()
  }

  private val asks = mutableListOf<Ask>()

  /**
   * The new ask's id, or null when the same page, host and realm is already asked and this joins
   * it. `page` counts main-frame requests, so a new page never joins an older page's ask.
   */
  fun add(page: Int, host: String, realm: String, answer: (AuthCredentials?) -> Unit): String? {
    asks.firstOrNull { it.page == page && it.host == host && it.realm == realm }?.let {
      it.answers.add(answer)
      return null
    }
    val ask = Ask(UUID.randomUUID().toString(), page, host, realm)
    ask.answers.add(answer)
    asks.add(ask)
    return ask.requestId
  }

  fun resolve(requestId: String, credentials: AuthCredentials?) {
    val ask = asks.firstOrNull { it.requestId == requestId } ?: return
    asks.remove(ask)
    for (answer in ask.answers) answer(credentials)
  }

  /** Cancels the asks of pages before `page`, returning their ids so JavaScript closes them. */
  fun cancelBefore(page: Int): List<String> {
    val cancelled = asks.filter { it.page < page }
    asks.removeAll(cancelled)
    for (answer in cancelled.flatMap { it.answers }) answer(null)
    return cancelled.map { it.requestId }
  }

  fun cancelAll(): List<String> = cancelBefore(Int.MAX_VALUE)
}

/**
 * The http(s) origins the newest page requested, at most [MAX_ORIGINS], so a challenge that names
 * only its host can be matched to a scheme and port. WebView's threads add; the main thread reads.
 */
internal class RequestedOrigins {
  private var page = 0
  private val origins = LinkedHashSet<String>()

  @Synchronized
  fun add(page: Int, scheme: String?, authority: String?) {
    if (page < this.page) return
    if (page > this.page) {
      this.page = page
      origins.clear()
    }
    val normalized = scheme?.lowercase()
    val webOrigin = normalized == "http" || normalized == "https"
    if (webOrigin && !authority.isNullOrEmpty() && origins.size < MAX_ORIGINS) {
      origins.add("$normalized://${authority.substringAfterLast('@')}")
    }
  }

  @Synchronized
  fun of(page: Int): List<String> = if (page == this.page) origins.toList() else emptyList()

  private companion object {
    const val MAX_ORIGINS = 32
  }
}
