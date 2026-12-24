import { isEnding } from "./model.js"
import type { Ending, Outcome } from "./model.js"
export interface Notice {
  readonly worker: string
  readonly outcome: Outcome | Ending
  readonly goal: string | undefined
  // False for a worker that RoboNanny cannot type to.
  readonly continues: boolean
  // Another process has taken the registration, so commands with this ID act on that process.
  readonly replaced?: boolean
}
// A longer prompt can be collapsed by the agent's TUI. Then nobody can check what the prompt holds.
const longestPath = 120
const goalText = ({ goal, worker }: Notice) =>
  goal === undefined
    ? "the goal you were given"
    : goal.length > longestPath
      ? `the goal file that nanny status ${worker} names`
      : `the goal in ${goal}`
const endings: Readonly<Record<Ending, string>> = {
  exited: "The worker process exited",
  disconnected: "The worker lost its terminal; its process may still run in the container",
  replaced: "Another process or conversation took this worker's place"
}
export const endedMessage = (ending: Ending) => endings[ending]
const finish = (worker: string) =>
  `If the goal is verifiably met, run nanny detach ${worker} and report. If blocked, report the exact blocker and what would unblock it.`
// What the reviewer does about a stopped worker, whether a notification or the setup command reports the stop.
export function reviewSteps(notice: Notice): string {
  const { continues, worker } = notice
  const inspect = `Review now against ${goalText(notice)}, using nanny capture ${worker} and the relevant evidence. Assume the user is away.`
  const act = continues
    ? `If authorized work remains, send the unmet goal once with nanny review ${worker} and nanny continue ${worker} REVIEW (text on stdin), and check that it reports a started turn. Leave methods to the worker. A progress report alone leaves the task open.`
    : "RoboNanny cannot send this worker input for you. If authorized work remains and your goal names a way to reach the worker, send the gap once that way. Otherwise that is the blocker."
  return `${inspect} ${act} ${finish(worker)} Never repeat uncertain input.`
}
export function notification(notice: Notice): string {
  const { outcome, replaced, worker } = notice
  if (outcome === "blocked")
    return `[nanny ${worker}] The worker has waited for a minute for an approval, a login or an answer. That belongs to the user, so do not answer it. Look at it with nanny capture ${worker}, then report the pane, the exact prompt and what would unblock it. Stay attached: after somebody answers, the next stop will reach you.`
  if (outcome === "background")
    return `[nanny ${worker}] Turn ended five minutes ago, but a background command of the worker still runs. If the worker rightly waits for that command, end your turn: its next stop will reach you. Otherwise: ${reviewSteps(notice)}`
  if (!isEnding(outcome)) return `[nanny ${worker}] Turn ended (${outcome}). ${reviewSteps(notice)}`
  const news = `[nanny ${worker}] ${endedMessage(outcome)}.`
  if (replaced === true)
    return `${news} Its registration now belongs to another agent, and its supervision is over. If you have not paired the new one, run nanny supervise again for ${goalText(notice)}. Do not detach it because of this message.`
  return `${news} It accepts no input and says nothing about success. Review what it left against ${goalText(notice)}. Assume the user is away. ${finish(worker)} RoboNanny never restarts a worker.`
}
