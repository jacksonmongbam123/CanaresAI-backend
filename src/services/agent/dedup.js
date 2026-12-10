/**
 * Run-scoped de-duplication (Task 5 requirement: "Prevent duplicate task execution").
 * Multiple specialists sharing one run, plus a model that is free to call the same
 * read tool more than once while reasoning, means the same (tool, args) pair can
 * legitimately come up twice in one run. Re-running a read is harmless but wasteful;
 * re-running a write would be a real bug (a second reminder, a second calendar event).
 * Pure function, no I/O, so it's trivial to unit-test in isolation.
 */
export function findDuplicateStep(steps, toolName, argsHash) {
  return (
    steps.find(
      (s) => s.type === 'tool_call' && s.toolName === toolName && s.argsHash === argsHash && s.status === 'succeeded'
    ) ?? null
  );
}
