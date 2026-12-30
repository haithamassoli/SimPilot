# Changelog

All notable changes to SimPilot. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/) (pre-1.0: minor versions may change behavior).

## [Unreleased]

### Added

- **Kept Android devices (experimental).** `simpilot android add <name> <app.apk>` creates an APKSim device that keeps its
  app data between sessions, and gives an existing one a new build. `android start [--t3] [<name>]` runs it, or the
  first free one, so two agents can each have a device. T3 Code shows it by its name. `android list` and
  `android remove` complete the set. Only `remove` deletes a device.
- **iPads in the pool.** `--device ipad` on `acquire` and `run` leases an iPad. Without it a request only gets an
  iPhone, so an iPad in the pool is never handed out by accident. `status` and `doctor` show the kind of each slot.
- **APKSim in T3 Code (experimental).** `simpilot android run --t3 <app.apk>` shows an APKSim session in T3 Code's
  Devices panel. A loopback-only, token-protected bridge streams the screen at up to 30 fps from APKSim's raw frame feed,
  with screenshots as the fallback, and passes on taps, drags and text. The app can be relaunched and reinstalled
  without closing the display.

## [0.2.1] — unreleased

Hardening and release preparation. No new features.

### Fixed

- **Lease recovery vs. heartbeats.** The reconciler could free a lease whose owner sent a heartbeat (or finished
  its hand-over) between planning and applying, and could shut down a simulator that was leased and released in
  that window. Recovery and shutdown compare the current lease or slot with the state they planned from.
  Heartbeats return lease details from the same atomic update.
- **Stale-lock cleanup.** Reclaiming a stale lock deleted by name only and could remove a newer holder of the same
  lock. Only the exact lock judged stale (name, token, expiry) is deleted now.
- **Boot-lock expiry.** The device lock expired after 8 minutes while a profile switch alone may take up to 15.
  Locks with a live holder now survive expiry. The boot lock refreshes before each device step, and a worker that
  loses its lock stops before the next step. The reconcile lock is refreshed per action.
- **PID reuse.** Liveness checks compared pids only. Owners, lock holders and queue waiters are now identified by
  PID and UTC process start time, so agents in different time zones agree on the holder's identity. Existing
  local-time records fall back to PID checks until those leases, locks, and tickets end.
- **Warm simulators under critical pressure.** Already-booted simulators were handed out regardless of memory.
  Critical memory pressure blocks warm leases at both scheduling and handover.
- **Capacity with outside simulators.** Booting simulators were not counted, and nothing reacted when simulators
  started outside SimPilot pushed the machine over `maxConcurrentSimulators`. Booting ones count now, and the
  reconciler shuts down idle, unreferenced pool simulators (least recently used first) until the machine is back at
  capacity. Each new boot rechecks capacity under the boot lock to catch external boots after scheduling.
- **Fail-safe observation.** A failing `simctl list` looked like "no devices" (every free slot could be quarantined),
  a failing `ps` looked like "no processes" (no protection for running work), and a failing `sysctl` let the memory
  gate pass. Observation failures now abort the pass or grant nothing; unknown memory pressure closes the boot gate
  but never causes a shutdown. A missing Xcode testing or previews device set counts as empty. Malformed listings
  and other listing failures still abort observation.
- **Shutdown ownership.** Release must atomically reserve the slot for shutdown, and a second release cannot clear
  that reservation. A failed release shutdown frees the lease and leaves shutdown pending. Pressure rollback also
  defers shutdown if a process has attached or process inspection fails.
- **CLI exit codes.** Observation and lost boot locks return 75. Manual shutdown propagates failed or skipped actions.
- **FIFO order.** Grants use the SQLite ticket insertion order, including when a waiter took its timestamp before
  an earlier ticket committed.
- **Validation false positives.** The logging process name and `[subsystem:category]` tag were treated as evidence of
  a call into a disabled service. Only the message text counts now.
- **Validation false negatives.** `launchd_sim` truncates requestor names to 15 characters, so long app and
  extension executables were classified as system noise; ExtensionKit extensions under `Extensions/` were ignored.
  Both are attributed to the app now. When `run` receives a wider warm profile, validation uses its actual disabled
  services and records the result against its fingerprint.
- **Learned features.** Concurrent learners could lose each other's updates, and an unreadable learned file was
  silently replaced. Writes are serialized through the state database, and an unreadable file is never
  overwritten.
- **Profile fallback.** Features of app-facing system UI (document/photo pickers) were learned permanently after any
  failed run, even when the failure was unrelated. They are now tried for the one bounded retry and learned only if
  that retry passes. A persistence error is logged and preserves the successful command result.
- **Node.js compatibility.** `npm test` failed before Node 26 (`node --test <dir>`), and binding `undefined` to
  SQLite failed on Node 22/24 when recording findings. The transaction helper no longer needs
  `DatabaseSync.isTransaction` (Node ≥ 22.16), so the minimum is Node 22.13. Node 22's SQLite experimental warning is
  no longer printed on every command.
- **Validation on other iOS runtimes.** `validate` looked up service names in the iOS 27.2 runtime whatever the
  configuration said. Without that runtime the map was empty, and an app's calls into some disabled services went
  unreported. It uses the configured `runtime` now.
- Benchmark output is labelled GiB (it always was GiB, printed as "GB").

### Added

- Regression tests for the hardening findings (`test/hardening.test.js`).
- GitHub Actions CI: unit tests on macOS with Node 22.13.0, 22, 24 and 26.
- `doctor` checks that `simctl` can list devices and reports unreadable memory pressure; `status` shows
  observation failures instead of crashing.
- `SECURITY.md`, `CONTRIBUTING.md`, this changelog, `docs/benchmarks.md` (methodology and reproduction), a
  compatibility section and SimSlim acknowledgement in the README.
- Test hooks: `SIMPILOT_FAIL_CMDS` (simulate failing host commands) and `SIMPILOT_FAKE_PRESSURE=@file` (pressure read
  from a file on every call, used by the live pressure scenarios).

### Changed

- State database schema v3 (adds process start-time columns). Existing databases migrate in place on first use;
  leases taken by 0.2.0 keep working (no start time recorded: pid-only liveness, as before). Do not run 0.2.0 and
  0.2.1 against the same state database at the same time: 0.2.0 does not maintain the new columns.

## [0.2.0] — 2026-12-06

Initial public repository.

- Fixed simulator pool with atomic leases, ownership tokens, heartbeats, TTL and strict-owner leases.
- FIFO queue with grant planning across waiters; warm-slot reuse; one boot at a time, held until the simulator
  settles.
- Resource protection: capacity cap, memory-pressure gate with hysteresis and a relaxed first-simulator rule,
  post-boot check with hold, reboot cooldown, pressure relief, replacement gating.
- Project analysis and per-project, per-task SimSlim profiles with fingerprints, overrides and safe switching
  (verify + doctor before hand-over, one repair, quarantine).
- Runtime validation of the unified log, findings, learned features and an opt-in bounded profile fallback.
- Reconciler with launchd agent: abandoned-lease and crash recovery, idle and deferred shutdown, never touching
  simulators in use by host processes.
- Agent instructions for Claude Code and Codex; `status`, `doctor`, `compat`, `cleanup`.

[0.2.1]: https://github.com/haithamassoli44/SimPilot/compare/92cc270...v0.2.1
[0.2.0]: https://github.com/haithamassoli44/SimPilot/tree/92cc270
