// Made-up event hooks: each records the event it was given.
import { calls } from "./record.mjs";

export const hooks = {
	request: (event) => calls.push(["request", event]),
	warning: (event) => calls.push(["warning", event]),
	failedJob: (event) => calls.push(["failedJob", event]),
};
