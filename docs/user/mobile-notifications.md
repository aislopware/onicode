# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

On the phone, open **Settings → Notifications** and turn on **Notifications**. The setting
belongs to the phone and covers every environment the app has added, including ones you add
later. Choose which events alert you under **Notify me about**.

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open Onicode; marks unfinished work stale after 10 minutes).

## Notes

**Live Activity** on iOS, **Live Updates** on Android 16 and newer, and **Ongoing notification**
on older Android show an environment's agents in the order they matter to you: the ones waiting
for you, then ones that failed, then ones still working, then ones that finished. A finished result stays for up to 15 minutes, or until you open its
thread on any device. What a subagent asks of you, such as an approval or a secret, shows on the
thread that started it.

While a finished result is still shown, new work in that environment updates the same one
instead of starting another. If you swipe one away, it stays away until it would have had
nothing left to show and new work starts. iOS keeps a Live Activity for at most eight hours, so work that runs longer gets a new
one then, also after a swipe. Updating the app removes its Live Activities; open the app once
after an update and running work gets a new one. Turning the switch off stops them and leaves
alerts on.

With more than one environment, **Show every environment on one card** picks the environment
whose card shows them all; the first one you added is chosen until you pick another. An
environment joins that card only once it is
[linked](./remote-access.md#link-another-environment) to the chosen one, and shows its own card whenever it cannot
reach it, as while the chosen machine is asleep. Choose **One card per environment** to give
each its own. Alerts still come from each environment.

## Alerts

A thread has at most one alert on the phone: when it has more news, the new alert takes the old
one's place. Alerts from the same environment stack together.

Opening a thread in the app clears its alert, however you got there. An alert for the thread you
are looking at in the app is not shown, and a thread that finishes or fails while you have it
open on any device, desktop included, sends no alert. A thread that finishes while snoozed sends no alert, and
its result stays off the Lock Screen, as on desktop.

## What leaves your machine

Apple and Google only deliver pushes sent with the app's own keys, so notifications travel
through a push gateway that holds them. For each notification the gateway receives the thread
title, the project name, and the agent's status, passes them to Apple or Google, and keeps
nothing. Your machine never receives the phone's push token, and the gateway accepts
notifications for your phone only from environments the phone registered with.

With **Notifications** off, nothing is sent.

## Stop notifications for a phone you no longer have

Revoke its session under **Authorized clients** in **Settings → Sharing & access** on the host,
or with `onicode auth session revoke <id>`. A revoked phone gets nothing further.

## When they do not arrive

- **This build names no push gateway**: the app was built without one. Each build of the app
  has its own gateway, set when it is built.
- **This environment uses another push gateway**: the environment does not list the app's
  gateway. Set `ONICODE_PUSH_GATEWAY_URLS` on that machine to the gateway your app was built
  for, in [`service.env`](./background-service.md#configure-the-service-environment) for a
  background service.
- **Could not get a push token**: on Android, the app was built without a Firebase project.
- **Unreachable**: the phone could not reach the environment to register. It retries when the
  app next opens.
- On Android, pushes need Google Play services, and force-stopping the app blocks them until you
  open it again.
- Notification permission and Android notification channels are controlled in system Settings.
