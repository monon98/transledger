/**
 * 应用层：调试控制器，管理断点与断点动作。
 */

/** 断点动作类型。 */
export type BreakpointAction = 'continue' | 'skip' | 'abort';

/** 调试控制器接口。 */
export interface DebugController {
  enabled: boolean;
  breakpoints: Set<string>;
  onBreakpoint(stage: string): BreakpointAction;
}

/**
 * 创建调试控制器。
 * @param enabled 是否启用调试，默认 false。
 * @returns 调试控制器实例。
 */
export function createDebugController(enabled = false): DebugController {
  const breakpoints = new Set<string>();
  return {
    enabled,
    breakpoints,
    onBreakpoint(stage: string): BreakpointAction {
      if (!enabled || !breakpoints.has(stage)) return 'continue';
      // 实际 UI 中会等待用户输入；此处默认 continue
      return 'continue';
    },
  };
}
