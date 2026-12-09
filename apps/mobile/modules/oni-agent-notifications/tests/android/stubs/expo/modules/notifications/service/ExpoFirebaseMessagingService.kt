package expo.modules.notifications.service

import android.app.Service
import android.content.Intent
import android.os.IBinder
import com.google.firebase.messaging.RemoteMessage

open class ExpoFirebaseMessagingService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  @Suppress("UnusedParameter")
  open fun onMessageReceived(remoteMessage: RemoteMessage) = Unit
}
