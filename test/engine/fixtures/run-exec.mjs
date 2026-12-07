// A stand-in for the command: it starts a child under the shim whose own child (the grandchild) writes its pid to a
// file and sleeps. The test SIGKILLs this process and checks that the grandchild dies too.
import { exec } from "../../../src/engine/exec.mjs";

const [pidFile] = process.argv.slice(2);
// `node --test` with no file list also runs this file on its own; with no pid file it has nothing to do.
if (!pidFile) process.exit(0);
await exec("sh", ["-c", `sleep 60 & echo $! > ${pidFile}; wait`], { timeoutMs: 60_000 });
