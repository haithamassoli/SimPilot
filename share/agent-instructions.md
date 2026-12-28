## iOS simulators: use SimPilot (shared pool)

This machine shares a fixed pool of iOS simulators between all agents, managed by `simpilot`.
Never create, erase, delete, boot or shut down simulators yourself, never run `xcrun simctl shutdown all` or
`simctl erase`, and never touch simulators outside the pool (the user's own devices) unless the user names one.

**Get a simulator** with the narrowest task that covers what you are testing:

    simpilot acquire --project <repo dir> --task <minimal|notifications|media|ai-ml|widgets|full> --owner "<agent/thread>"

Tasks: `minimal` plain UI flows · `notifications` push/local/live activities · `media` camera/photos/audio/web ·
`ai-ml` on-device ML/Apple Intelligence · `widgets` · `full` when unsure. Without `--project` you get a conservative profile.
It waits in a FIFO queue when the pool is busy or memory is tight (exit 75 = try again later, `--no-wait` to not wait).
It prints `SIMPILOT_UDID`, `SIMPILOT_TOKEN`, `SIMPILOT_DESTINATION`. Use **only that UDID**, explicitly, everywhere:
`xcodebuild -destination "id=<UDID>"`, `xcrun simctl … <UDID>`, `maestro --device <UDID>`, T3 `device_open deviceId=<UDID>`.
Never use `booted` as a device name.
You get an iPhone. For an iPad add `--device ipad` (to `acquire` or `run`), only when the test needs one: there may be
a single iPad in the pool, and the command waits while another agent has it.

**Keep the lease alive**: `simpilot heartbeat --token <TOKEN>` at least every 10 minutes during long work. A lease
without heartbeats expires after 15 minutes (it is kept while xcodebuild/maestro/etc. are visibly using the simulator).

**Prefer `run` for one-shot commands** — it acquires, heartbeats, and releases automatically:

    simpilot run --project . --task minimal -- xcodebuild test -scheme App -destination "id={udid}"

**If something fails with "connection invalid", "No such process" or "service unavailable"**, the profile may have
disabled a service the app needs. Check before debugging the app:

    simpilot validate --token <TOKEN> --bundle <app bundle id>

Exit 5 means the app called a disabled service. Finish or stop your test, `release`, then `acquire` again: the needed
features are learned for this project/task automatically, or add `--expand` for the project's full profile.
Never try to change the profile of a leased simulator yourself.

**When done**, close everything that uses the simulator first (T3 `device_close` without shutdown, stop xcodebuild,
maestro, `simctl spawn`), then:

    simpilot release --token <TOKEN>

The simulator stays warm for the next agent and shuts down after 3 idle minutes. After a T3 device session the
agent-device runner keeps the simulator in use for a few minutes; that is expected — do not kill it.

`simpilot status` shows the pool, leases and queue; `simpilot doctor` checks the setup.
Do not erase app data or Keychain unless your task requires it: pool simulators keep app state between sessions.
