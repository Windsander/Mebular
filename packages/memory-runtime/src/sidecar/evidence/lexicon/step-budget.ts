// Shared per-classify step budget (P1-5): never reset per clause/template/schedule.
// Unit = 1 elementary step (1 AST node, 1 char scan step, 1 token scan step, 1 binary-search probe).
export const BUDGET_EXCEEDED_CODE = 'SCOPE_OR_TOKEN_CAP';

export interface StepBudget {
  tick(n?: number): void;
  usedSteps(): number;
  maxStepsValue(): number;
}

export class BudgetExceededError extends Error {
  readonly code: string;
  constructor() {
    super(BUDGET_EXCEEDED_CODE);
    this.name = 'BudgetExceededError';
    this.code = BUDGET_EXCEEDED_CODE;
  }
}

export function createStepBudget(maxSteps: number): StepBudget {
  if (!Number.isSafeInteger(maxSteps) || maxSteps <= 0) throw new Error('INVALID_STEP_BUDGET_LIMIT:' + String(maxSteps));
  let used = 0;
  return Object.freeze({
    tick(n = 1) {
      used += n;
      if (used > maxSteps) throw new BudgetExceededError();
    },
    usedSteps() { return used; },
    maxStepsValue() { return maxSteps; },
  });
}

// Synchronous per-invocation budget context: stack is non-empty ONLY inside runInSharedStepBudget.
// Zero cross-request retention (popped in finally); pure w.r.t. nested synchronous calls.
const budgetStack: StepBudget[] = [];
export function currentStepBudget(): StepBudget | null {
  return budgetStack.length > 0 ? budgetStack[budgetStack.length - 1]! : null;
}
export function runInSharedStepBudget<T>(maxSteps: number, fn: (budget: StepBudget) => T): T {
  const budget = createStepBudget(maxSteps);
  budgetStack.push(budget);
  try { return fn(budget); } finally { budgetStack.pop(); }
}
