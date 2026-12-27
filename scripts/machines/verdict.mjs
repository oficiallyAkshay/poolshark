/**
 * scripts/machines/verdict.mjs: what the several-machines run must have seen, judged apart from docker so a test can take any
 * step out and see the run fail. `observed` is what scripts/acceptance-machines.mjs read from the two machines:
 *   run        { code, lane, text }                       a job sent through the `remote` setting
 *   resend     { code, out }                              the same job id sent again
 *   waited     { code, out }  collected { code, out }     a detached job read with `wait` and with `collect`
 *   cancel     { cancelCode, cancelOut, collectCode, collectOut }
 *   failover   { killed, restarted, runCode, collectCode, collectOut, waitCode, resendCode, resendOut, cancelCode }
 *   starts     { <marker>: how many times the receiver's stand-in program started that job }
 * It returns the list of faults; an empty list is a pass.
 */
export const ANSWER = "answer from the stand-in";

/** Each job of the run, with the marker its prompt holds: every one starts once on the second machine. */
export const JOBS = { run: "fast-hello", waited: "slow-one", cancelled: "slow-two", failover: "slow-three" };

export function verdict(o = {}) {
	const faults = [];
	const need = (ok, why) => ok || faults.push(why);
	const { run, resend, waited, collected, cancel, failover: f, starts = {} } = o;

	// run: the job is sent through the `remote` setting and ends on the second machine.
	need(run?.code === 0 && run?.lane === "remote", `run: the job did not run through the remote setting (exit ${run?.code}, lane ${run?.lane})`);
	need(String(run?.text ?? "").includes(ANSWER), "run: the answer of the second machine did not come back");

	// dedupe: the same id sent again is refused and starts nothing.
	need(resend?.code === 5 && /already seen/.test(resend?.out ?? ""), `dedupe: the same job id was not refused (exit ${resend?.code})`);

	// wait says a detached job is done; collect gives its answer.
	need(waited?.code === 0 && /\bdone\b/.test(waited?.out ?? ""), `wait: did not say the detached job was done (exit ${waited?.code})`);
	need(collected?.code === 0 && String(collected?.out).includes(ANSWER), `collect: did not give the answer of the detached job (exit ${collected?.code})`);

	// cancel: the job stops, and it is not started again.
	need(cancel?.cancelCode === 0 && /cancel/i.test(cancel?.cancelOut ?? ""), `cancel: the job was not cancelled (exit ${cancel?.cancelCode})`);
	need(cancel?.collectCode === 1 && /cancel/i.test(cancel?.collectOut ?? ""), `cancel: collect did not say the job was cancelled (exit ${cancel?.collectCode})`);

	// failover: the second machine is lost during a job. The job is not lost (its end is read, with its reason) and not run again.
	need(f?.killed === true && f?.restarted === true, "failover: the second machine was not stopped and started during the job");
	need([1, 5].includes(f?.runCode), `failover: the run did not end as failed after the machine came back (exit ${f?.runCode})`);
	need(f?.collectCode === 1 && /restarted while this job ran/.test(f?.collectOut ?? ""), `failover: collect did not read the job's end (exit ${f?.collectCode})`);
	need([0, 1].includes(f?.waitCode), `failover: wait did not read the job's end (exit ${f?.waitCode})`);
	need(f?.resendCode === 5 && /already seen/.test(f?.resendOut ?? ""), `failover: the same job id was not refused after the restart (exit ${f?.resendCode})`);
	need(f?.cancelCode === 0, `failover: cancel of an ended job did not exit 0 (exit ${f?.cancelCode})`);

	// never run twice: each job started once on the second machine, and nothing else started.
	for (const [name, marker] of Object.entries(JOBS)) need(starts[marker] === 1, `${name}: ${marker} started ${starts[marker] ?? 0} times on the second machine, not once`);
	const extra = Object.keys(starts).filter((m) => !Object.values(JOBS).includes(m));
	need(extra.length === 0, `a job nobody sent started on the second machine: ${extra.join(", ")}`);
	return faults;
}
