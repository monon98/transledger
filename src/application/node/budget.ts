/**
 * 应用层：付费节点预算控制骨架。
 */
export interface BudgetState { spent: number; limit: number; }
export function canSpend(state: BudgetState, amount: number): boolean {
  return state.spent + amount <= state.limit;
}
export function recordSpend(state: BudgetState, amount: number): BudgetState {
  return { ...state, spent: state.spent + amount };
}