# Account pools

A pool groups accounts of one provider, so a thread can keep working when one account runs out. Manage pools in **Settings → Providers → Account pools**.

## Choose the order

Each account has a tier. Onicode picks the first account in this order that can run now. Inside a tier your drag order decides, except that a Balanced account with clearly more quota left goes first:

1. **Burn First**: used up completely before the others, for example a shared account.
2. **Balanced**: your everyday accounts.
3. **Reserve**: used only when nothing above can run.

A **Paused** account gets no work.

## Auto or one account

Choose the account under the pool's models in the model picker.

- **Auto** lets the pool choose, and move the thread later.
- **A named account** pins the thread. It never moves, whatever happens to that account.

To go back after a move, pick the earlier account. That pins the thread to it.

## What moves an Auto thread

| What happened                                                   | What Onicode does                                                                                                |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| The account reached its limit, was signed out or lost the model | Continues on the next account at once                                                                            |
| The agent process stopped again after two retries               | Tries one other account                                                                                          |
| The account was paused, disabled or removed                     | Uses another account from the next message                                                                       |
| A better tier has room again                                    | Returns between messages if that loses no context: 30 minutes after the last move, once the prompt cache is cold |

High usage alone, a full account or a status Onicode cannot read never moves a thread.

A move keeps the provider's own session when both accounts share it. Otherwise the new account starts a session with a summary of the thread and your files as they are.

**Auto-failover on quota limit** and **Auto-reclaim Burn First** in the pool's settings turn the moves after a failure and the return to Burn First off.

## Retry and resume

- **A crash, a lost connection, a provider error or a single rate limit** says nothing about the account. Onicode retries on the same account after 5 seconds and again after a minute, in every thread, pinned or not.
- **Every account is out**: the thread resumes when the first one resets. A pinned thread waits for its own account. Turn this off with **Settings → Threads → Resume after usage limits**, or cancel it in the thread.
- **You stop the thread**: nothing starts again.

While Onicode is about to continue, the thread shows as working and sends no alert. If it cannot continue, you get one alert. If every account is out for longer, that alert says when the thread resumes.

## See why

- The thread shows a line such as "Moved from Work to Personal: usage limit reached" or "Retried after the agent process stopped".
- **Settings → Providers → Account pools** shows which accounts are out and when they return.
