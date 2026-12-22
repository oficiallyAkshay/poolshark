# Approve each reset

With `"claims": { "mode": "ask" }` poolshark claims no reset by itself. The two rules stay the same:

1. Every credit key and login is out of room: one reset, on the login at 95% weekly use or more whose own weekly reset is furthest away and more than 24 hours off.
2. A reset is about to expire: it is claimed in its own last 30 minutes, also when the login is not full. The login's own weekly reset coming sooner does not move the claim earlier.

When a rule wants a reset, poolshark makes one request. A rule 2 request is made when the reset has 24 hours left, so you have time to answer.

```bash
poolshark resets requests          # each request: login, weekly use, when it resets by itself, when the reset ends, the rule and its reason
poolshark resets approve <id>      # a yes
poolshark resets reject <id>       # a no
```

No answer is a no. An approved request is claimed only when its rule still holds on a fresh reading: if the login reset by itself or has room again, nothing is claimed and the request says why. One request is claimed once, on one machine or two. `poolshark status` shows the open requests, and each new request is one `reset-request` line in the event file (`events/<day>.jsonl` in the state folder), so a watcher of that file can tell you.
