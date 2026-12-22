# Run the tick

`poolshark tick` reads credit spend, warns before a grant or reset expires and claims a reset that is about to end. Run it every 15 minutes: status warns after an hour without a tick. Use the full path of the command (`command -v poolshark` prints it), because cron and launchd start with a short `PATH`.

Cron, one line in `crontab -e`:

```
*/15 * * * * /full/path/to/poolshark tick
```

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
