// A job like a claude run with tool servers: it starts a server that ignores SIGTERM and holds the output open, and the server starts one of
// its own; both stay in the job's group. The job prints "done", then exits after `lifeMs` (argument 2), or runs until stopped when it is 0.
import { spawn } from "node:child_process";

// The server ends by itself after two minutes, so a test run that is cut before its clean-up leaves nothing for long.
const SERVER = "process.on('SIGTERM', () => {}); if (process.argv[1] === 'child') require('child_process').spawn(process.execPath, ['-e', process.argv[2], 'grandchild'], { stdio: ['ignore', 'inherit', 'inherit'] }); setTimeout(() => process.exit(0), 120000);";
spawn(process.execPath, ["-e", SERVER, "child", SERVER], { stdio: ["ignore", "inherit", "inherit"] });
process.stdout.write("done");
const lifeMs = Number(process.argv[2] ?? 0);
if (lifeMs > 0) setTimeout(() => process.exit(0), lifeMs);
else setTimeout(() => process.exit(0), 120_000);
