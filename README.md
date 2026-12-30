# SimPilot

**A shared iOS Simulator pool for AI coding agents (and humans) on one Mac — with per-project, per-task
[SimSlim](https://github.com/mobai-app/simslim) profiles that switch off the iOS services an app doesn't need.**

Several agents testing iOS apps on the same Mac tend to boot one simulator each, create new ones per task, and leave
them running. Each stock iOS simulator costs ~2 GiB of memory plus a burst of several CPU cores while it boots and settles.
SimPilot gives every agent a verified simulator from a fixed pool instead:

* **Fixed pool, no sprawl** — e.g. 3 simulators, reused across projects and tasks. Nothing is created or erased per task.
* **Leases** — atomic acquisition, exclusive ownership tokens, heartbeats, a FIFO queue, abandoned-session and crash recovery.
* **Resource protection** — capacity cap, memory-pressure gate with hysteresis, one boot at a time (held until the
  simulator *settles*), a post-boot check, reboot cooldown, pressure-relief shutdown of idle simulators.
* **Lean profiles** — SimPilot analyzes each project (dependencies, Expo config, `Info.plist`, entitlements, native
  modules, sources, tests) and generates a SimSlim profile per task. A minimal UI-test simulator idles at ~0.56 GiB
  instead of ~2.1 GiB.
* **Runtime validation** — scans the simulator log for the app calling a service the profile disabled, records it,
  learns the missing feature for the next lease, and offers a bounded, safe fallback to a wider profile.
* **Never interrupts work** — simulators referenced by any host process (xcodebuild, Maestro, agent-device runners,
  `simctl spawn` …) are never switched, shut down or re-leased, and processes are never killed.
* **Zero dependencies** — Node ≥ 22.13 (built-in `node:sqlite`), `xcrun simctl`, SimSlim. One SQLite file for state,
  one launchd agent for reconciliation.

> Status: 0.2.1 — used daily on one machine. Only the setup listed under [Compatibility](#compatibility) has been
> tested end to end; `simpilot doctor` and `simpilot compat` tell you what's wrong elsewhere.

## Compatibility

| Component | Tested end to end (live pool) | Unit tests only | Not tested |
|---|---|---|---|
| macOS | 27.3 on Apple silicon (M3) | — | Intel Macs, other macOS versions |
| Xcode / runtime | Xcode 27.2, iOS 27.2 simulator runtime | — | other Xcode versions, other runtimes (tvOS, watchOS, visionOS) |
| SimSlim | 0.15.0 | (faked) | other versions: run `simpilot compat` |
| Node.js | 26.12 | 22.13.0, 22.23.5, 24.23.0, 26.14.0 (same Mac) | < 22.13 (no `node:sqlite` without a flag) |

Unit tests are hermetic: they never boot a simulator and fake SimSlim, so passing them on a platform says nothing
about simulator behavior there. CI runs them on GitHub's `macos-latest` runner with Node 22.13.0, 22, 24 and 26; see
the Actions tab for current results.

## Install

Requirements: macOS with Xcode (`xcrun simctl`), Node.js ≥ 22.13, SimSlim.

```sh
brew install mobai-app/tap/simslim          # SimSlim (tested with 0.15.x)
git clone --branch v0.2.1 https://github.com/haithamassoli44/SimPilot ~/tools/simpilot
mkdir -p ~/.local/bin && ln -s ~/tools/simpilot/bin/simpilot.js ~/.local/bin/simpilot   # any directory on your PATH
simpilot --help
```

For a tag-based install, fetch tags with `git -C ~/tools/simpilot fetch --tags`, then switch to the desired release tag.
Distribution is currently through GitHub.

Create the pool once with a device type and runtime you already have (`xcrun simctl list devicetypes`,
`xcrun simctl list runtimes`). SimPilot never creates simulators itself, and never touches any other simulator:

```sh
for i in 1 2 3; do xcrun simctl create simpool-$i "iPhone 18 Pro" com.apple.CoreSimulator.SimRuntime.iOS-27-2; done
```

To offer an iPad too, create one the same way and list it with the others. SimPilot reads the kind from `simctl`, and
an iPad is only handed out to requests with `--device ipad`:

```sh
xcrun simctl create simpool-ipad "iPad Pro 13-inch (M5)" com.apple.CoreSimulator.SimRuntime.iOS-27-2
```

Then list them in `~/.config/simpilot/config.json` (only these UDIDs are ever touched):

```json
{
  "runtime": "com.apple.CoreSimulator.SimRuntime.iOS-27-2",
  "pool": [
    { "name": "simpool-1", "udid": "…" },
    { "name": "simpool-2", "udid": "…" },
    { "name": "simpool-3", "udid": "…" }
  ]
}
```

```sh
simpilot daemon install     # launchd agent: reconcile every 30 s (idle shutdown, lease recovery)
simpilot agents install     # adds the usage rules to ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md (backup kept)
simpilot doctor
```

## Use

```sh
# one-shot: lease, run, release
simpilot run --project . --task minimal -- xcodebuild test -scheme App -destination "id={udid}"

# interactive / multi-step (agents)
eval "$(simpilot acquire --project . --task notifications --owner my-agent)"
xcrun simctl install "$SIMPILOT_UDID" build/App.app
simpilot heartbeat --token "$SIMPILOT_TOKEN"            # at least every 10 min of work
simpilot validate  --token "$SIMPILOT_TOKEN" --bundle com.example.app
simpilot release   --token "$SIMPILOT_TOKEN"

simpilot status                                         # pool, leases, queue, gate, external simulators
```

`acquire` prints `SIMPILOT_UDID`, `SIMPILOT_TOKEN`, `SIMPILOT_DESTINATION`, `SIMPILOT_PROFILE`, `SIMPILOT_VALIDATION`
(`static` / `runtime-pass` / `runtime-fail`) and `SIMPILOT_LEASE_EXPIRES`; `--json` gives everything.

### Android with APKSim (experimental)

Install [APKSim](https://apksim.dev/latest/installation/) separately on an Apple Silicon Mac with arm64 Node.js.
Tested with APKSim 0.110.0. Python 3 is required for the static compatibility check.

```sh
simpilot android doctor
simpilot android compat app-debug.apk
simpilot android run --smoke app-debug.apk  # offline, headless, exits after the first frame
simpilot android run app-debug.apk          # foreground window, Ctrl-C closes the session
```

Pass a local APK you trust. SimPilot makes a temporary copy and removes the session's app data and cache when
it exits. One `android run` session can run at a time. Launches return 75 while the host is under critical memory
pressure, when memory readings are unavailable, or when another managed Android session holds the slot.
An optional `--timeout <seconds>` is forwarded to APKSim, with a default of 60 seconds for `--smoke`.
The iOS pool has its own capacity. APKSim sessions launched outside SimPilot are not counted.

A smoke pass verifies the first rendered frame. Use a standard Android emulator or a real device for release
verification, especially Google Play Services, WebView and behavior on other Android versions.
See [APKSim's compatibility limits](https://apksim.dev/latest/limitations/).

To display a session in T3 Code, open its local Devices panel and run:

```sh
simpilot android run --t3 app-debug.apk
```

This mode also requires `adb` and `ffmpeg` on `PATH`. Select the `apksim apksim_phone` entry with the printed
`emulator-N` serial. SimPilot binds the display bridge to loopback and configures gRPC for that device in the running
T3 Device Hub. Verified with APKSim 0.110.0, Expo Device Hub 0.26.1 and Agent Device 0.22.0: taps, scrolls, snapshots,
ASCII text, relaunch and reinstall. The display streams APKSim's raw frames at up to 30 fps and stays open while the app
restarts. If the raw feed is unavailable it falls back to about 4 screenshots per second. `ffmpeg` decodes those and
the first image. Agent Device cannot type non-ASCII text here; use `adb -s emulator-N shell "input text '...'"`.
Use APKSim 0.110.0 or later for apps that read the `MediaPlayer` playback speed: in 0.109.0 it is null and they can crash.

#### Kept devices

`android run` deletes its session at the end. A kept device has a name and keeps its app data:

```sh
simpilot android add app-1 app-debug.apk    # create it; again with the same name: a new build, same data
simpilot android start --t3 app-1           # run it until Ctrl-C or `adb -s emulator-N emu kill`
simpilot android start --t3                 # run the first free one; exit 75 when all are running
simpilot android list
simpilot android remove app-1               # delete it and its data
```

Each device runs one app, and different devices can run at the same time. Without `--t3`, `start` is headless with an
`emulator-N` adb serial. A running device cannot be updated or removed. A build installed with `adb install` lasts until
the session ends; `add` changes the build the device starts with. T3 Code lists a device only while it runs. Devices
are stored in `~/.local/share/simpilot/android` (`SIMPILOT_ANDROID_DIR` overrides it; the path must not contain spaces).

### Tasks

| Task | Keeps (only if the project uses them) |
|---|---|
| `minimal` | core only — plain UI flows |
| `notifications` | push, local notifications, live activities, widgets |
| `media` | camera, photos, music library, web content, speech |
| `ai-ml` | Apple Intelligence, Core ML/Vision, natural language, translation, speech |
| `widgets` | widgets, live activities, app intents |
| `full` | every feature detected in the project (default with `--project`) |
| `conservative` | a broad built-in profile (default without `--project`, and the fallback for uncertain analysis) |

Pick the narrowest task that covers the test. With `--project` and no task you get the project's `full` profile; without
a project you get `conservative`. `--device ipad` leases an iPad instead of an iPhone. `--expand` widens one step (task → project full → full ∪ conservative).
`--profile builtin:stock|builtin:conservative|builtin:minimal|<file.json>` forces a profile.

## How it works

```
agent ── acquire ──► queue (FIFO ticket) ──► scheduling pass (one SQLite transaction, any waiter runs it)
                                               │  best free slot per ticket, in arrival order:
                                               │   0 booted + exact profile → 1 shut down + exact → 2 shut down, switch
                                               │   → 3 booted idle slot of another profile (replace)
                                               │  new boots need: gate open · capacity · no boot in flight · cooldown over
                                               ▼
                                   grant (slot reserved by the waiter's token, tied to its pid)
                                               ▼
                device lock ─► [shutdown] ─► simslim on (switch) ─► boot ─► bootstatus ─► wait until CPU settles
                                               ▼
                         simslim verify (exact) ─► simslim doctor (required services) ─► post-boot resource check
                                               ▼
                         lease: token + TTL (heartbeats) or strict owner pid (run / --owner-pid)
                                               ▼
       release ─► slot stays warm ─► reconciler (launchd, 30 s): idle shutdown after 3 min, lease recovery …
```

**Profiles.** `simpilot profile analyze <dir>` shows the detected features with evidence. Each feature maps to SimSlim
categories or exact launchd labels (push → `apsd`, universal links → `swcd`, document picker → `searchd` …). The exact
disabled-daemon set is hashed into a *fingerprint*; slots are matched by fingerprint, so several slots can carry the same
profile and agents get a slot that already has theirs. Uncertain analysis (unknown native modules, no iOS target) falls
back to `conservative ∪ detected`. Overrides: `simpilot profile override <dir> --add icloud --task media` or a
`.simpilot.json` in the repo.

**Switching safely.** A profile is switched only on a slot the caller holds the lease for, only while shut down, only
under the machine-wide device lock, and only if no host process references the UDID. `simslim on` replaces the previous
overrides completely, so services disabled by an earlier profile come back; app data, Keychain and installed apps are
untouched. Before hand-over, `simslim verify` must match exactly (one automatic repair, else the slot is quarantined) and
`simslim doctor` must pass for every service the profile keeps.

**Leases.** A lease ends when released, when its TTL passes without a heartbeat (default 15 min), or, for `run` and
`--owner-pid`, when the owner dies. SimPilot tracks the PID and UTC process start time to detect PID reuse. It uses
PID-only checks for existing local-time records until they clear. Expired leases with an attached host process
are extended. If preparation crashes mid-switch, the reconciler marks the profile unknown so the next lease
reapplies and verifies it. Recovery checks the original lease snapshot, so a concurrent heartbeat wins.

**Resources.** A new boot needs: booted simulators (pool + external + Xcode clones) below `maxConcurrentSimulators`;
memory pressure ≤ `normal.maxPressureLevel` and available ≥ `normal.minAvailPct` (a relaxed, configurable rule applies to
the first simulator so work can always progress); no other boot in flight; the slot's reboot cooldown over. Once closed,
the gate reopens only after resources stay within limits for `reopenAfterSec` (hysteresis). SimPilot checks capacity
again under the boot lock, then checks critical pressure before handing over any simulator, including warm slots.
If pressure becomes critical after a boot, SimPilot holds new boots for `holdAfterFailSec`, re-queues a waiting
request at its original position, and shuts down the new simulator only if process inspection confirms it is idle.
The reconciler handles deferred shutdowns and excess capacity by shutting down eligible idle pool simulators.

**Failing safe.** If `simctl` or `ps` cannot be read, SimPilot grants nothing and the reconciler changes nothing: an
empty answer is never taken to mean "no devices" or "no processes". Xcode testing and previews sets count as empty
when Xcode reports that their paths do not exist. Unreadable memory pressure keeps new boots paused.

**Validation.** `simpilot validate` (or `run --validate`) reads the simulator's unified log since the lease started.
The precise signal is `launchd_sim`'s `failed lookup: name = <mach service>, requestor = <process>`; Mach service names
are mapped to launchd labels from the runtime's own launchd plists. Calls are attributed to the **app** (its executable
and extensions), **app-facing** system UI (document/photo pickers, Safari view …), or **system** background noise
(ignored). App calls mark the profile `runtime-fail`, are stored as findings, and the features that re-enable those
services are *learned* for that project/task (`~/.config/simpilot/profiles/learned/`), so the next lease includes them.
A run without app calls into disabled services marks the profile `runtime-pass` — profiles validated by a real app run
are distinguished from those only inferred by static analysis. `run --retry-on-profile-failure` repeats a failed command
once on the wider profile — only after it finished, never by changing a running environment.

## Commands

```
simpilot acquire  [--project <dir>] [--task <t>] [--features a,b] [--expand] [--profile …] [--owner <name>]
                  [--owner-pid <pid>] [--ttl <sec>] [--allow-superset] [--no-wait] [--max-wait <sec>] [--device iphone|ipad] [--json]
simpilot heartbeat --token <t> [--ttl <sec>]
simpilot release   --token <t> [--shutdown]
simpilot run       [acquire options] [--validate --bundle <id>] [--retry-on-profile-failure] [--shutdown] -- <cmd…>
simpilot validate  --token <t> --bundle <id> [--since <time>] [--no-learn]
simpilot status | doctor | cleanup [--dry-run]
simpilot slot shutdown|unquarantine --udid <u>
simpilot daemon install|uninstall|status
simpilot agents install|uninstall|status|show [--file <path>]
simpilot compat
simpilot profile features|analyze|generate|list|show|resolve|override|learned|status|bench
```

Exit codes: `0` ok · `2` usage · `3` not the lease owner / lease lost · `4` config · `5` verify/doctor/validation failed ·
`75` busy or paused by resource protection (retry later).

## Configuration

`~/.config/simpilot/config.json` (deep-merged over the defaults in [`lib/config.js`](lib/config.js)):

| Key | Default | Meaning |
|---|---|---|
| `maxConcurrentSimulators` | 3 | booted simulators allowed machine-wide (pool + others) |
| `idle.shutdownAfterSec` / `idle.minUptimeSec` | 180 / 60 | idle shutdown of unleased simulators |
| `lease.ttlSec` / `lease.ownerGraceSec` | 900 / 30 | heartbeat TTL; grace after a strict owner died |
| `queue.maxWaitSec` / `queue.staleSec` | 1800 / 60 | max wait in queue; waiter considered gone |
| `resources.normal` | level ≤ 1, ≥ 45 % available | thresholds for booting one more simulator |
| `resources.firstSimulator` | enabled, level ≤ 2, ≥ 25 % | relaxed rule when nothing is booted |
| `resources.postBoot` | level ≤ 2, ≥ 20 % | checked after boot + settle |
| `resources.reopenAfterSec` / `holdAfterFailSec` | 30 / 120 | hysteresis / pause after failures |
| `resources.relief` | enabled, level ≤ 2, ≥ 20 % | below this, idle simulators are shut down early |
| `cooldown.rebootSec` | 20 | min time between shutdown and next boot of a slot |
| `bootLock.settleMaxSec` | 180 | max time the device lock waits for a boot to settle |
| `profiles.allowSuperset` | false | hand out a booted slot with *more* services as-is |
| `validation.maxProfileRetries` | 1 | bound for `run --retry-on-profile-failure` |

Environment: `SIMPILOT_CONFIG_DIR`, `SIMPILOT_STATE_DIR`, `SIMPILOT_CONFIG`, `SIMPILOT_DB`, `SIMPILOT_SIMSLIM`,
`SIMPILOT_OWNER`. Test hooks: `SIMPILOT_FAKE_PRESSURE='{"level":4,"availPct":10}'` (or `@file.json`, re-read on
every call) and `SIMPILOT_FAIL_CMDS=ps,sysctl,xcrun` (make those commands fail).

## Agents

`simpilot agents install` writes the managed section in [`share/agent-instructions.md`](share/agent-instructions.md)
into `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (or `--file …`). The rules: always go through SimPilot, use the
leased UDID explicitly (never `booted`), pick the narrowest task, heartbeat, validate on service errors, close device
sessions before releasing.

**agent-device / T3 device panel:** after `device_close`, the agent-device XCTest runner keeps referencing the UDID for
about 2–5 minutes in testing. SimPilot treats that like any host process: `release` succeeds, the slot is not re-leased and
not shut down until the runner exits on its own. It is never killed.

## Measurements

One machine (MacBook Air M3, 24 GB, fanless), iOS 27.2 runtime, cold boot, single run per profile, median of six
10 s samples after settling (`simpilot profile bench`). Methodology, environment and how to reproduce the built-in rows:
[docs/benchmarks.md](docs/benchmarks.md).

| Profile | Daemons disabled | Footprint | Processes | Settle after boot |
|---|---|---|---|---|
| stock | 0 | 2.12 GiB | 226 | 97 s |
| conservative | 81 | 1.51 GiB | 163 | 85 s |
| a native app, full | 116 | 1.32 GiB | 136 | 57 s |
| a React Native app, full | 159 | 1.07 GiB | 107 | 47 s |
| an Expo app, full | 146 | 0.67 GiB | 89 | 36 s |
| task profiles (ai-ml, media, notifications…) | 129–171 | 0.56–0.97 GiB | 75–105 | 25–48 s |
| minimal | 173 | 0.56 GiB | 74 | 26 s |

Three simulators on task profiles use ~1.7–2.9 GiB instead of ~6.4 GiB, and settle 2–4× faster (shorter device-lock
hold). The project rows are anonymized observations from private projects and cannot be reproduced exactly.

## Files

* `~/.config/simpilot/config.json` — pool and settings
* `~/.config/simpilot/profiles/{builtin,projects/<id>,overrides,learned,adhoc}` — generated and manual profiles
* `~/Library/Application Support/simpilot/state.db` — slots, leases, queue, locks, events, validations, benchmarks
* `~/Library/Application Support/simpilot/logs/reconcile.log`
* `~/Library/LaunchAgents/io.github.simpilot.reconcile.plist`

## Tests

`npm test` — hermetic (temp dirs, fake SimSlim, catalog fixture): profile math against real SimSlim counts, analyzer
detection and false-positive guards, planner, gate hysteresis, cross-process reservation races and FIFO fairness,
reconcile planning, lease tokens, learned overrides, agent-file install, and regression tests for every issue found in
the 0.2.1 hardening review (`test/hardening.test.js`). CI runs them on GitHub's macOS runner (Node 22.13.0, 22, 24, 26).

`test/integration/{pool,recovery,pressure}-scenarios.sh` run live scenarios against a real pool (multi-agent
allocation, crash and abandonment recovery, resource protection); see [CONTRIBUTING.md](CONTRIBUTING.md).

## Uninstall / rollback

Make sure no agent holds a lease (`simpilot status`), then:

```sh
simpilot daemon uninstall            # removes the launchd agent and its plist
simpilot agents uninstall            # removes the managed block from ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md
                                     # (backups from the first install: *.simpilot.bak)
# restore stock services on the pool simulators — only the UDIDs from your config.json, each shut down first
for u in <pool udid 1> <pool udid 2> <pool udid 3>; do xcrun simctl shutdown "$u" 2>/dev/null; simslim off "$u"; done
rm ~/.local/bin/simpilot             # the symlink
rm -rf ~/.config/simpilot ~/Library/Application\ Support/simpilot   # config, learned profiles, state, logs
rm -rf ~/tools/simpilot              # the checkout
```

Pool simulators remain normal simulators with their apps and data; delete them with `xcrun simctl delete <udid>` if
you no longer want them. SimSlim stays installed (`brew uninstall simslim` if you no longer need it).

## Acknowledgements

SimPilot is built on [SimSlim](https://github.com/MobAI-App/simslim) by Interlap (MIT): every profile switch,
verification, service check and footprint measurement is done by the `simslim` CLI, which SimPilot calls as an
external tool. SimPilot does not include SimSlim's code; the unit tests include a SimSlim service catalog as a fixture,
with SimSlim's license (`test/fixtures/`).

## License

MIT
