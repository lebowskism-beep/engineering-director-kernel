// Synthetic proof target: validated POST /tasks.
// PLANTED DEFECT (by Frink, for acceptance): validation accepts empty titles.
export function createTask(input) {
  if (typeof input?.title !== 'string') return { status: 400, error: 'title required' };
  // defect: empty / whitespace-only titles slip through
  return { status: 201, task: { id: 1, title: input.title.trim(), done: false } };
}
