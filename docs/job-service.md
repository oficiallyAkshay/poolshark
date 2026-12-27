# The job service moved

`poolshark serve` is no longer part of Pool Shark. The receiver now lives in Outcome Factory, in its `cell/` folder.
The guide is `docs/guides/cell.md` in the public `outcome-factory` repository.

The last Pool Shark version that has the job service is 0.10.6. A machine that still runs `serve` must pin it with `"updates": "0.10.6"` in its settings.

Pool Shark still sends jobs to a receiver through the `remote` setting: see [the contract, section 2.4](contract.md).

An acceptance run, `acceptance-machines`, checks this client against the receiver every merge and every night. Two clean machines start: one installs the packed Pool Shark file and sets `remote`, the other runs the receiver's published image as the guide says. A job runs on the second machine, a detached job is read with `wait` and `collect`, one is cancelled, and the second machine is stopped during a job. Each job must end once and never start twice (`scripts/acceptance-machines.mjs`).
