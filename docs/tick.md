# Run the tick

`poolshark tick` reads credit spend, warns before a grant or reset expires and claims a reset that is about to end. Run it every 15 minutes: status warns after an hour without a tick. Use the full path of the command (`command -v poolshark` prints it), because cron and launchd start with a short `PATH`.

Cron, one line in `crontab -e`:

```
*/15 * * * * /full/path/to/poolshark tick
```

Each tick also repairs the common faults of a machine that nobody watches, and gives one `repair` event for each: a stale lock, a broken settings file (the last good one stays in use), an old account reading, a login that expired (skipped, one notice), a job service that is out of reach (jobs run here and it is asked again after a growing wait), a version that does not start (the one before comes back) and a nearly full disk (finished job folders are removed; a folder with unpushed work never). A fault repaired 3 times in an hour is not repaired again: it gives one alarm event with the reason. `poolshark doctor` lists each fault with its state, and `poolshark doctor --fix` repairs now. The list is in [the contract, section 13](contract.md).

launchd, one job in `~/Library/LaunchAgents/poolshark.tick.plist`, then `launchctl load ~/Library/LaunchAgents/poolshark.tick.plist`:

```
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>poolshark.tick</string>
  <key>ProgramArguments</key><array><string>/full/path/to/poolshark</string><string>tick</string></array>
  <key>StartInterval</key><integer>900</integer>
</dict>
</plist>
```
