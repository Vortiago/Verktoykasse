// The part of the terminal UI that tui.tsx uses. OpenCode provides these modules when it loads the
// plugin, so they are written out here and not installed.

declare module "solid-js" {
  export function createSignal<T>(): [() => T | undefined, (value: T | undefined) => void]
  export function onCleanup(callback: () => void): void
  export function onMount(callback: () => void): void
  export function Show<T>(props: { when: T | undefined; children: (value: () => T) => unknown }): JSX.Element
}

declare module "@opentui/solid/jsx-runtime" {
  export namespace JSX {
    type Element = unknown
    interface ElementChildrenAttribute {
      children: unknown
    }
    interface IntrinsicElements {
      text: { fg?: unknown; wrapMode?: "none"; children?: unknown }
    }
  }
}
