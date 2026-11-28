package expo.modules.onipreviewtunnel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class AuthChallengesTest {
  private val answers = mutableListOf<String>()

  private fun answer(label: String): (AuthCredentials?) -> Unit = { credentials ->
    answers.add("$label ${credentials?.username ?: "cancelled"}")
  }

  @Test
  fun oneAskPerRealmIsAnsweredOnceAndTheRestAreCancelled() {
    val challenges = AuthChallenges()
    val staging = challenges.add(1, "localhost", "Staging", answer("page"))!!
    assertNull(challenges.add(1, "localhost", "Staging", answer("icon")))
    val admin = challenges.add(1, "localhost", "Admin", answer("admin"))!!

    challenges.resolve(staging, AuthCredentials("ada", "pw"))
    challenges.resolve(staging, null)
    assertEquals(listOf("page ada", "icon ada"), answers)

    assertEquals(listOf(admin), challenges.cancelAll())
    assertEquals(emptyList<String>(), challenges.cancelAll())
    challenges.resolve(admin, AuthCredentials("late", ""))
    assertEquals(listOf("page ada", "icon ada", "admin cancelled"), answers)
  }

  @Test
  fun aNewPageNeverJoinsAnOlderPagesAskAndOutlivesItsCancel() {
    val challenges = AuthChallenges()
    // WebView names no port, so a page on another port looks like the same host and realm.
    val stale = challenges.add(1, "localhost", "Staging", answer("old"))!!
    val fresh = challenges.add(2, "localhost", "Staging", answer("new"))
    assertNotNull(fresh)

    // The new page's cancel can run after its own challenge arrived.
    assertEquals(listOf(stale), challenges.cancelBefore(2))
    challenges.resolve(fresh!!, AuthCredentials("ada", "pw"))
    assertEquals(listOf("old cancelled", "new ada"), answers)
  }

  @Test
  fun requestedOriginsKeepOnlyTheNewestPagesWebOrigins() {
    val origins = RequestedOrigins()
    origins.add(1, "http", "localhost:3000")
    origins.add(2, "HTTP", "ada:pw@localhost:5173")
    origins.add(2, "http", "localhost:5173")
    origins.add(2, "blob", "localhost:5173")
    // A request of the page before arrives late.
    origins.add(1, "http", "localhost:3000")
    origins.add(2, "https", "[::1]:8443")

    assertEquals(listOf("http://localhost:5173", "https://[::1]:8443"), origins.of(2))
    assertEquals(emptyList<String>(), origins.of(1))
  }
}
