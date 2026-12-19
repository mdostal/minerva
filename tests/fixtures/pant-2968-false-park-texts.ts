// PANT-2968: the pending "question" text of five real runs that sat parked waiting_on_human
// (41 turns each) on a turn that asked nothing. Regression input for the classifier, the engine
// and the report.
export const FALSE_PARK_TEXTS = [
  "Continue waiting?",
  "Idle, no new task — ready whenever you have one.",
  "No task is currently in progress; awaiting your next request.",
  "All 5 code review findings fixed on the CD branch ...",
  "Should I open a pull request to merge the 7 session commits ...?",
] as const;
