// The part of the terminal UI that tui.tsx uses. OpenCode provides these modules when it loads the
// plugin, so they are written out here and not installed.

declare module "solid-js" {
  export function createSignal<T>(): [() => T | undefined, (value: T | undefined) => void]
  export function createSignal<T>(initial: T): [() => T, (value: T) => void]
  export function createEffect(callback: () => void): void
  export function createMemo<T>(read: () => T): () => T
  export function onCleanup(callback: () => void): void
  export function Show<T>(props: { when: T | undefined; fallback?: unknown; children: (value: () => T) => unknown }): JSX.Element
  export function Index<T>(props: { each?: readonly T[]; fallback?: unknown; children: (item: () => T) => unknown }): JSX.Element
}

declare module "@opentui/solid" {
  export type { JSX } from "@opentui/solid/jsx-runtime"
  export function useTerminalDimensions(): () => { height: number; width: number }
}

declare module "@opentui/solid/jsx-runtime" {
  export namespace JSX {
    type Element = unknown
    interface ElementChildrenAttribute {
      children: unknown
    }
    interface IntrinsicElements {
      text: {
        fg?: unknown; wrapMode?: "none"; selectable?: boolean; children?: unknown
        onMouseOver?: () => void; onMouseOut?: () => void
        onMouse?: (event: { type: string; button: number; isDragging?: boolean; stopPropagation(): void }) => void
      }
      box: {
        flexDirection?: "row"; justifyContent?: "space-between"; flexShrink?: number
        paddingX?: number; paddingY?: number; gap?: number; children?: unknown
        onSizeChange?: (this: { height: number }) => void
      }
      scrollbox: { focused: boolean; height: number; scrollX: boolean; children?: unknown }
      strong: { children?: unknown }
      span: { style: { fg: unknown }; children?: unknown }
    }
  }
}
