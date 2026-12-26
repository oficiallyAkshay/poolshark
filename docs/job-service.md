# The job service moved

`poolshark serve` is no longer part of Pool Shark. The receiver now lives in Outcome Factory, in its `cell/` folder.
The guide is `docs/guides/cell.md` in the public `outcome-factory` repository.

The last Pool Shark version that has the job service is 0.10.6. A machine that still runs `serve` must pin it with `"updates": "0.10.6"` in its settings.

Pool Shark still sends jobs to a receiver through the `remote` setting: see [the contract, section 2.4](contract.md).
