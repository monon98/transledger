export type BreakpointAction = 'continue' | 'skip' | 'abort';

export interface DebugController {
  enabled: boolean;
  breakpoints: Set<string>;
  onBreakpoint(stage: string): BreakpointAction;
}

export function createDebugController(enabled = false): DebugController {
  const breakpoints = new Set<string>();
  return {
    enabled,
    breakpoints,
    onBreakpoint(stage: string): BreakpointAction {
      if (!enabled || !breakpoints.has(stage)) return 'continue';
      // In a real UI this would await user input; here default continue
      return 'continue';
    },
  };
}
