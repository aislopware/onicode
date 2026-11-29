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
  fun aChallengeNamesTheMainFramesOriginOnlyUntilAnythingElseIsRequested() {
    val origin = MainFrameOrigin()
    origin.request(1, "HTTP", "ada:pw@localhost:5173")
    assertEquals("http://localhost:5173", origin.of(1))
    // A main-frame redirect to another port on the same host is where its challenge comes from.
    origin.request(1, "http", "localhost:3000")
    assertEquals("http://localhost:3000", origin.of(1))
    // A newer page's main frame cancels the older one's request; a late one of it changes nothing.
    origin.request(2, "https", "[::1]:8443")
    origin.request(1, "http", "localhost:3000")
    assertEquals("https://[::1]:8443", origin.of(2))
    assertNull(origin.of(1))

    // A sub-resource can be redirected to any port unseen, as /api to localhost:3000 can be.
    origin.release()
    assertNull(origin.of(2))
    origin.request(2, "http", "localhost:5173")
    assertNull(origin.of(2))

    val other = MainFrameOrigin()
    other.request(1, "blob", "localhost:5173")
    assertNull(other.of(1))
  }

  @Test
  fun aNewPageIsNotNamedWhileAnEarlierPagesRequestCanStillBeChallenged() {
    val origin = MainFrameOrigin()
    origin.request(1, "http", "localhost:5173")
    // Page 1 commits and sends /api to localhost:3000.
    origin.release()
    // Page 2's main frame goes out before /api's 401 arrives, and that names only the host.
    origin.request(2, "http", "localhost:5173")
    assertNull(origin.of(2))
  }
}
