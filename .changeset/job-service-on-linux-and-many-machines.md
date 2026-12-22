---
"poolshark": minor
---

The job service runs on Linux, in a container image (Node, git, claude and Pool Shark, as a user who is not root). `/health` answers 503 with the reason until git and claude start and the state folder can be written. A client can list several service machines (`remote.urls`) and a job is never run twice. `service.maxLoad` and `service.minFreeMemMb` refuse new jobs while the machine is over its limit. `GET /jobs/<id>?steps=1` and `run` tell a job's steps as they happen, and a job that is not taken says why. `ownLogin` uses the machine's own Claude login.
