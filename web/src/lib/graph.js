// Index only the declared edges. Eligibility and phase completion come from the hub.
/** @param {import('./api').GraphPhase[]} phases */
export function indexGraph(phases) {
  const tasks = phases.flatMap(phase => phase.tasks.map(task => ({ ...task, phase })));
  const byId = new Map(tasks.map(task => [task.id, task]));
  const byPhase = new Map(phases.map(phase => [phase.id, phase]));
  const dependents = new Map(tasks.map(task => [task.id, []]));
  const following = new Map(phases.map(phase => [phase.id, []]));
  for (const phase of phases) {
    for (const id of phase.prerequisites) following.get(id)?.push(phase);
  }
  for (const task of tasks) {
    for (const id of task.prerequisites) dependents.get(id)?.push(task);
  }
  return { tasks, byId, byPhase, dependents, following };
}
