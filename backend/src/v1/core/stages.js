import { setJobProgress } from "./queue.js";

/**
 * Stage progress for a job made of a few named steps ("Fetching the sitemap", ...). Writes the same { done, total, unit,
 * current, log } object the progress screens read, so a job without a natural item count still shows a moving bar and what it is
 * doing. stage(label) marks the previous stage finished and the named one running; finish() fills the bar.
 */
export function stages(jobId, total, unit = "steps") {
  const p = { done: 0, total, unit, current: null, ok: 0, failed: 0, log: [] };
  const note = (level, message) => { p.log = [...p.log, { at: new Date().toISOString(), level, message }].slice(-40); };
  return {
    async stage(label) {
      if (p.current) { p.done = Math.min(total, p.done + 1); p.ok = p.done; }
      p.current = label; note("info", label);
      await setJobProgress(jobId, p);
    },
    async warn(message) { note("warn", message); await setJobProgress(jobId, p); },
    async finish(label = "Done") {
      p.done = total; p.ok = total; p.current = null; note("info", label);
      await setJobProgress(jobId, p);
    },
  };
}
