# Push notifications

An environment cannot push to a phone by itself: APNs and FCM accept pushes only from whoever holds
the app's keys. The [push gateway](../../infra/push-gateway) holds them. A gateway serves the builds
signed for it and nothing else: ours serves the maintainers' builds, which are not distributed
publicly, and anyone who builds the app from source runs their own. It is not a shared service. It
is still reachable by anyone and trusts no environment, so the design is about what a stranger's
server can make the app's push identity do.

## Who proves what

1. **The device proves it runs the real app.** iOS uses App Attest and Android uses hardware key
   attestation, checked against the app ids and signing certificates the gateway is configured for.
   The gateway answers with a sealed credential naming the device's key. This proves a real
   install is asking, not that the push tokens it later names are its own: it makes abuse cost a
   real phone per identity instead of a script, and deliveries are rate limited per token whichever
   grant carries it.
2. **The device chooses its environments.** It signs a request naming an environment's public key
   and its own push tokens, and gets back one sealed grant per token. The device hands the grants to
   the environment over that environment's HTTP API.
3. **The environment signs each delivery** with the key the grant names. A grant that leaks is
   useless without that key, and an environment can only reach devices that chose it.

The environment never holds a push token, only grants it cannot open. The gateway builds the APNs
and FCM payloads itself from a [typed message](../../packages/contracts/src/pushGateway.ts): an
environment decides the words of an alert and the rows of an activity, never the payload. Keep it
that way. A pass-through field is a way to send arbitrary pushes as Onicode.

## The gateway keeps no state

Challenges, credentials, and grants are sealed with the gateway's key and carry their own expiry,
so the Worker has no database, and nothing to leak but the keys. Do not add storage to it for a
feature that a field in a sealed token can carry. The cost is that a grant cannot be revoked one at
a time before it expires; an environment stops using a grant when its device is removed, and
rotating the sealing key revokes everything.

## What the environment does

[PushNotifications](../../apps/server/src/push/PushNotifications.ts) follows thread changes and
decides what each registered device should see.

- **It does no work until a device registers.** The first registration seeds its view of the
  threads from a snapshot.
- **A device belongs to the session that registered it.** Another session needs access management
  to see, test, replace, or remove it; otherwise knowing a device id would be enough to silence
  someone's phone. Devices of a revoked or expired session get nothing and are deleted at the next
  start, so revoking a phone's session is also how to stop its notifications from another client.
- **Finishing is confirmed before it is announced.** A thread that still has queued work looks
  finished for a moment between runs, so a move to completed waits five seconds for a contradiction,
  and an unseen failure waits two seconds so a watching client can record a visit first. A result
  already seen when it is confirmed sends no alert: clients record a visit only while a person is at
  them, so someone watched it finish.
- **One card can show every environment, through the one the device chose.** The gateway keeps
  nothing, so it cannot merge environments, and the app cannot from the background. A device
  names one environment (`activityHub`); every other environment linked to it hands its threads
  over the link, and ends its own card for that device while that one says it shows them. They
  resend every few minutes and leave the card when they go quiet, as a laptop asleep does, and
  one that cannot reach the chosen environment shows its own card. Alerts stay with each
  environment, which alone knows when a thread was seen.
- **A Live Activity is started by push once per card, and again after eight hours.** A card
  stays up while it shows results, so work that comes back updates it instead of starting
  another: iOS budgets push-to-start, each start needs the app to register the new card's token,
  which it often cannot do from the background, and a quiet environment with one thread would
  otherwise start a card per message. An activity the person swiped away stays gone until the
  card would have had nothing left to show and new work begins. But iOS ends every activity eight hours after its start,
  and an environment with a thread always waiting on someone never stops all work, so a start
  holds back the next one for those eight hours only. APNs is the only witness to a swipe or an
  ended card, and a late one: it keeps accepting updates for a card that is gone, then answers
  `410 Unregistered` after a delay Apple does not specify. So an accepted update does not mean
  the card is on screen, and a card's age, not APNs, says when to replace it.
- **The app reports a card it lost to an update.** Installing an app update or reinstalling
  removes its Live Activities while work goes on and the start's hold still runs. Nothing tells
  the environment, and the app cannot tell a removed card from a swiped one by looking. A swipe
  never changes the app's build, so the app remembers the build that last registered with each
  environment, and when that changed and no card of the environment is left, its registration
  says `liveActivityLost`. The environment then forgets the card and its start. The phone may be
  updated before the environment is, so the app keeps the report for an environment that does not
  yet say it accepts one.
- **Only a changed count, a visible phase or row change, and the keepalive are sent to a Live Activity at high priority.**
  APNs holds a low-priority update back until the phone finds it convenient, which left a card a
  count or phase behind for minutes, and would let a keepalive arrive after the card had called
  itself out of date. iOS throttles an app that sends too many high-priority ones in an hour, so a
  metadata-only rename stays low. The environment marks the update, since the gateway keeps nothing
  to compare against.
- **A thread shown under another has no row.** What a subagent or side chat asks of the person
  shows on the listed thread above it, and alerts for it, by the rule the thread lists roll
  requests up with ([`childThreadRequest`](../../packages/shared/src/agentAwareness.ts)). A
  secret or link card is a turn item, so no runtime request says that it opened or closed.

Registration is plain HTTP, not a WebSocket method, because the app registers a Live Activity's
update token from the background, where it has no socket.
