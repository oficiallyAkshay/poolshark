# Pool Shark on one machine, a second Mac, or a Linux or cloud host

This guide takes you from an empty machine to jobs that run on another machine. Each part has the same steps: install, token, start at boot, a check that it works, update, and stop and remove.

Every command in a block marked `step=` is run by CI (`acceptance-machines.yml`) on two clean Linux machines, a server and a client, with a made-up account and a stand-in `claude`. CI fails when a command here stops working, or when this guide and the code differ. The two Mac blocks (`on=mac`) cannot run on Linux: CI only checks that they are well formed.

```
 your machine ("the client")                     the second machine ("the server")
 poolshark run ...  ---- HTTP + bearer token --->  poolshark serve  ---> claude (its own login)
        \                                            keeps a record of each job id
         \-- if the server never took the job, it runs here
```

## Read this first: keep the service on a private network

- **Never put the service on the public internet.** Bind it to the address of the machine on a private network (a VPN or a mesh network between your own machines), or to `127.0.0.1` and reach it through an SSH tunnel. Set `service.host` to that address. Never `0.0.0.0` on a machine that has a public address. Close the port in the firewall for every other address.
- The service speaks plain HTTP. The private network is the only encryption and the only door. `GET /health` needs no token; every other route does.
- **A holder of the service token can** send any prompt to the server's Claude login and spend its limits; read the answer of any job whose id it knows; cancel jobs; and, when `service.repos` lists repositories, make that machine fetch, work in and push a branch of each listed clone with the machine's own git login (never to `main`, never a delete). It cannot read the server's files or keys by itself, but a prompt can ask Claude to do so within the job's permissions.
- So: one token for each pair of machines, long and random, kept in a file only its owner can read, never in a repository, a chat or a command line. Change it (step 3, then the same on every client) when a machine is lost or a person leaves.
- The Claude token lets whoever holds it use your account. Keep it in the same kind of file.

## 1. Install (every machine)

Pool Shark needs Node 22 or later. Install it from npm; the command is the same on a Mac and on Linux. Use a Node whose global folder your own user can write (a user-level Node or `npm config set prefix`), so that `poolshark update` can change it.

```sh on=client step=install
npm install -g poolshark
```

```sh on=client step=version
poolshark --version
```

The Claude Code program is the one thing Pool Shark starts. A machine that serves jobs (part 3) also needs `git`: its health check answers 503 with `git does not start` until git is installed (`sudo apt-get install -y git` on Debian or Ubuntu). Install it on every machine that runs jobs (the server, and a single machine):

```sh on=client step=install-claude
sudo npm install -g @anthropic-ai/claude-code
```

## 2. One machine

Everything runs on this machine, with its own Claude login.

**Token.** Make a long-lived Claude token with `claude setup-token` and keep it in a file only you can read. Never put it in `config.json`. The settings name where the token is read, never the token itself.

```sh on=client step=one-token
mkdir -p ~/.config/poolshark
printf 'export CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$CLAUDE_TOKEN" > ~/.config/poolshark/env
chmod 600 ~/.config/poolshark/env
echo '. ~/.config/poolshark/env' >> ~/.profile
```

```sh on=client step=one-config
mkdir -p ~/.poolshark
cat > ~/.poolshark/config.json <<'EOF'
{ "ownLogin": true, "secrets": { "adapter": "env" } }
EOF
```

**Check.** `self-test` starts every part once and prints one line each; it exits 0 only when none failed. `tick` reads credit and warns before it expires.

```sh on=client step=one-check
poolshark self-test
poolshark run --kind judgment -- "say hello"
```

**Start at boot.** One machine runs no service. Only `poolshark tick` runs on a schedule, every 15 minutes: the cron line and the launchd job are in [Run the tick](tick.md). Use the full path from `command -v poolshark`.

**Update.** Pool Shark installs its own fixes by itself, in the `tick`. To do it now, and to go back:

```sh on=client step=update-check
poolshark update --check
```

```sh on=client step=update
poolshark update
poolshark --version
```

```sh on=client step=update-back
poolshark update --back
poolshark --version
```

Set `"updates": "off"` in `config.json` to stop updates, or `"updates": "0.1.0"` to pin one version.

**Stop and remove.**

```sh on=client step=one-remove
npm uninstall -g poolshark
rm -rf ~/.poolshark ~/.config/poolshark
```

Also remove the cron line or the launchd job you added, and the `. ~/.config/poolshark/env` line of `~/.profile`.

## 3. A second machine that serves jobs

The same steps on a second Mac (3a) or a Linux or cloud host (3b). Pick the address first: the address of the machine on your private network. On the server, set it once:

```sh
export SERVE_ADDRESS=your-server-private-address
export CLAUDE_TOKEN=the-token-from-claude-setup-token
```

### 3b. Linux or cloud host (a service run by systemd)

A user with no login runs the service and owns its folder, so that it can update itself. Install Pool Shark as that user, in its own folder.

```sh on=server step=serve-user
sudo useradd --system --create-home --home-dir /var/lib/poolshark --shell /usr/sbin/nologin poolshark
sudo install -d -m 755 /etc/poolshark
```

```sh on=server step=serve-install
sudo -u poolshark npm install -g --prefix /var/lib/poolshark/npm poolshark
```

```sh on=server step=serve-install-claude
sudo npm install -g @anthropic-ai/claude-code
```

**Token.** One file holds the service token and the Claude token. Only root reads it (systemd gives it to the service).

```sh on=server step=serve-token
printf 'POOLSHARK_SERVICE_TOKEN=%s\nCLAUDE_CODE_OAUTH_TOKEN=%s\n' "$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")" "$CLAUDE_TOKEN" | sudo tee /etc/poolshark/env >/dev/null
sudo chmod 600 /etc/poolshark/env
```

Settings. `repos` lists the repositories this machine serves, each the absolute path of a clone with an `origin` it can fetch and push; leave it out when you send only plain jobs. `maxConcurrent`, `maxLoad` and `minFreeMemMb` make the machine refuse new jobs while it is busy.

```sh on=server step=serve-config
sudo tee /etc/poolshark/config.json >/dev/null <<EOF
{
  "ownLogin": true,
  "secrets": { "adapter": "env" },
  "service": { "host": "$SERVE_ADDRESS", "port": 8000, "tokenField": "POOLSHARK_SERVICE_TOKEN", "maxConcurrent": 2 }
}
EOF
```

**Start at boot.** `Restart=always` also starts the new version after an update: `update` stops the service with a stop signal, it finishes its running jobs, and systemd starts it again.

```sh on=server step=serve-unit
sudo tee /etc/systemd/system/poolshark.service >/dev/null <<'EOF'
[Unit]
Description=Pool Shark job service
After=network-online.target
Wants=network-online.target

[Service]
User=poolshark
Environment=POOLSHARK_CONFIG=/etc/poolshark/config.json
Environment=POOLSHARK_STATE_DIR=/var/lib/poolshark
EnvironmentFile=/etc/poolshark/env
ExecStart=/var/lib/poolshark/npm/bin/poolshark serve
Restart=always
RestartSec=2
TimeoutStopSec=1800

[Install]
WantedBy=multi-user.target
EOF
```

```sh on=server step=serve-start
sudo systemctl daemon-reload
sudo systemctl enable --now poolshark
```

**Check.** The answer is `{"ok":true,...}`. A `503` lists what is missing (git, `claude`, or a state folder that cannot be written). `systemctl status poolshark` and `journalctl -u poolshark` show the rest.

```sh on=server step=serve-check
curl -fsS "http://$SERVE_ADDRESS:8000/health"
```

**Update.** The service updates itself with the `tick` of its own user, or by hand:

```sh on=server step=serve-update
sudo -u poolshark POOLSHARK_STATE_DIR=/var/lib/poolshark POOLSHARK_CONFIG=/etc/poolshark/config.json /var/lib/poolshark/npm/bin/poolshark update
```

The service drains (its running jobs finish on the old version) and starts again on the new one. To go back:

```sh on=server step=serve-back
sudo -u poolshark POOLSHARK_STATE_DIR=/var/lib/poolshark POOLSHARK_CONFIG=/etc/poolshark/config.json /var/lib/poolshark/npm/bin/poolshark update --back
```

**Stop and remove.**

```sh on=server step=serve-remove
sudo systemctl disable --now poolshark
sudo rm /etc/systemd/system/poolshark.service
sudo rm -rf /etc/poolshark
sudo userdel --remove poolshark
sudo npm uninstall -g @anthropic-ai/claude-code
```

`systemctl stop poolshark` alone stops the service until the next boot; the job it is running ends first.

### 3a. A second Mac (a service run by launchd)

Install and make the token and the settings as in 3b, with your own user in place of `poolshark`, `~/.poolshark/config.json` for the settings and `~/.config/poolshark/env` for the tokens (`chmod 600`). Then one launchd job starts the service at login and again when it stops. Replace `HOME-FOLDER` with the full path of your home folder, and the program path with `command -v poolshark`.

```xml on=mac step=mac-plist
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>poolshark.serve</string>
  <key>ProgramArguments</key><array><string>HOME-FOLDER/.npm-global/bin/poolshark</string><string>serve</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>POOLSHARK_SERVICE_TOKEN</key><string>PASTE-THE-SERVICE-TOKEN</string>
    <key>CLAUDE_CODE_OAUTH_TOKEN</key><string>PASTE-THE-CLAUDE-TOKEN</string>
    <key>PATH</key><string>/usr/local/bin:/usr/bin:/bin:HOME-FOLDER/.npm-global/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>HOME-FOLDER/.poolshark/serve.log</string>
</dict>
</plist>
```

The file holds both tokens, so make it yours alone: `chmod 600 ~/Library/LaunchAgents/poolshark.serve.plist`.

```sh on=mac step=mac-start
launchctl load ~/Library/LaunchAgents/poolshark.serve.plist
```

Check with `curl -fsS "http://$SERVE_ADDRESS:8000/health"` as in 3b. Update with `poolshark update`: the stop signal makes the service drain, and `KeepAlive` starts the new version. Stop and remove:

```sh on=mac step=mac-remove
launchctl unload ~/Library/LaunchAgents/poolshark.serve.plist
rm ~/Library/LaunchAgents/poolshark.serve.plist
```

Then `npm uninstall -g poolshark` and remove `~/.poolshark` and `~/.config/poolshark`.

## 4. Send jobs from your own machine

Install as in step 1. Copy the service token from the server's `/etc/poolshark/env` over a channel you trust (never a chat or a repository), and keep it in a file only you can read.

```sh
export SERVICE_TOKEN=the-token-from-the-server
```

```sh on=client step=client-token
mkdir -p ~/.config/poolshark
printf 'export POOLSHARK_SERVICE_TOKEN=%s\n' "$SERVICE_TOKEN" > ~/.config/poolshark/env
chmod 600 ~/.config/poolshark/env
grep -q config/poolshark/env ~/.profile || echo '. ~/.config/poolshark/env' >> ~/.profile
```

```sh on=client step=client-config
cat > ~/.poolshark/config.json <<EOF
{
  "role": "dev",
  "secrets": { "adapter": "env" },
  "remote": { "url": "http://$SERVE_ADDRESS:8000", "tokenField": "POOLSHARK_SERVICE_TOKEN" }
}
EOF
```

For several servers, use `"remote": { "urls": ["http://one:8000", "http://two:8000"], "tokenField": "..." }`: a job goes to the first that takes it.

**Check.** `doctor` makes four checks without a job (the service answers, its token is present, its repository list, free accounts), prints one line each and changes nothing. It exits 0 only when all four pass. Then one job:

```sh on=client step=client-check
poolshark doctor
poolshark run --kind judgment -- "say hello"
```

You see `lane=remote` and the answer. **Start at boot, update, stop:** the client runs no service; schedule `poolshark tick` as in [Run the tick](tick.md), update as in part 2, and remove as in part 2.

```sh on=client step=client-tick
poolshark tick --dry-run
```

## 5. When the server goes away

A job the server took (it answered 202) belongs to the server: the client never runs it again anywhere else, so it never runs twice. If the server stops during the job, your `run` keeps asking for it; when the server starts again, the job ends as failed (exit 1, "the job service restarted while this job ran") and it is not started again. The same id sent again is refused (exit 5). Read the job with its id, then send it with a new id if you want it to run:

```sh on=client step=client-collect
poolshark collect "$JOB_ID" || true
```

A job the server never took (it was down, full or draining) runs on your own machine only if the machine has a lane of its own. `poolshark run` prints `lane=none` with a code (`unreachable`, `no-token`, `repo-not-listed`, `accounts-full` or `draining`) when no lane takes a job.
