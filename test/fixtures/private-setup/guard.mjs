// A made-up caller guard: one caller name is refused.
import { calls } from "./record.mjs";

export const callerGuard = async (job) => (calls.push(["callerGuard", job.caller]), job.caller === "night-shift" ? { refused: "night-shift may not run here" } : null);
