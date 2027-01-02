// The sidebar lists the coordinator's threads. The panel shows their saved tasks and summaries.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import type { MouseEvent, ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup, type Accessor, type JSX } from "solid-js"
import { isResolved, matchingWorkers, orderedWorkers, progress, readWorkers, resolutionAction, sidebarWorkers, taskLabels, threadTitle, watchWorkers, workerKey, type Worker } from "./sidebar.ts"
import { setResolution, type ResolutionAction, type Target } from "./threads.ts"
import { coordinatorCards, draftID, refreshCoordinatorCards, threadChat, threadExchange, threadView, trackThreadView, userChoice } from "./questions/host.ts"
import { keepLatestReply, legacyAdmissions } from "./questions/exchange.ts"
import { questionAttention, questionCode, visibleQuestionLimit, type CardView } from "./questions/state.ts"

const panelName = "ocbox.workers"
type ThreadDraft = { text: string, cards: string[], id?: string }
type Drafts = Map<string, ThreadDraft>

function confirmResolve(context: ReturnType<typeof usePlugin>, worker: Worker) {
  return context.ui.dialog.confirm({
    title: `Resolve ${threadTitle(worker)}?`,
    message: "This hides the assignment from the sidebar. You can reopen it in /threads.",
    label: { confirm: "Resolve", cancel: "Cancel" },
  })
}

async function updateAssignment(owner: string, target: Target, action: ResolutionAction, stillHere: () => boolean) {
  const latest = (await readWorkers(owner, AbortSignal.timeout(10_000))).find(item => workerKey(item) === workerKey(target))
  if (!stillHere()) return
  if (!latest || resolutionAction(latest) !== action) throw new Error(`This thread is no longer ready to ${action}`)
  // The launcher checks the binding and activity again while holding the thread lock.
  await setResolution({ sessionID: owner }, target, action)
}

function click(action: () => void) {
  return (event: MouseEvent) => {
    if (event.button !== 0 || event.isDragging) return
    event.stopPropagation()
    action()
  }
}

function useWorkers(sessionID: () => string) {
  const [workers, setWorkers] = createSignal<Worker[] | null | undefined>(null)
  const [revision, setRevision] = createSignal(0)
  createEffect(() => {
    const id = sessionID()
    setWorkers(null)
    createEffect(() => {
      revision()
      onCleanup(watchWorkers(id, setWorkers))
    })
  })
  return { workers, refresh: () => setRevision(value => value + 1) }
}

function Status(props: { worker: Worker, action?: JSX.Element }) {
  const context = usePlugin()
  function colour() {
    const { text } = context.theme
    if (isResolved(props.worker)) return text.muted
    if (props.worker.activity === "failed") return text.feedback.error.base
    if (props.worker.activity === "permission") return text.feedback.warning.base
    if (props.worker.tasks.some(task => task.status === "blocked")) return text.feedback.warning.base
    return text.muted
  }
  return (
    <>
      <box flexDirection="row" height={1} gap={1}>
        <text flexGrow={1} flexShrink={1} minWidth={0} selectable={false} fg={colour()} wrapMode="none" truncate>{progress(props.worker)}</text>
        {props.action}
      </box>
      <Show when={props.worker.needsAnswer}>
        <text fg={context.theme.text.feedback.warning.base} wrapMode="none">Needs your answer</text>
      </Show>
    </>
  )
}

function QuestionCard(props: { card: CardView, choose: (option: string) => Promise<void> }) {
  const context = usePlugin()
  const [busy, setBusy] = createSignal(false)
  async function choose(option: string) {
    if (busy() || props.card.state !== "open") return
    setBusy(true)
    try { await props.choose(option) } catch (error) {
      context.ui.toast.show({ variant: "error", message: error instanceof Error ? error.message : "Could not answer" })
    } finally { setBusy(false) }
  }
  return (
    <box flexShrink={0}>
      <text>{questionCode(props.card)} {props.card.text}</text>
      <Show when={props.card.state === "open"}>
        <box flexDirection="row" flexWrap="wrap" gap={1}>
          <text fg={context.theme.text.feedback.warning.base}>{questionAttention(props.card) ?? "Needs your answer"}</text>
          <For each={props.card.options}>{option => (
            <text selectable={false} fg={context.theme.text.base} onMouseUp={click(() => void choose(option))}>[{option}]</text>
          )}</For>
        </box>
      </Show>
      <Show when={props.card.answer}>
        {(answer: Accessor<NonNullable<CardView["answer"]>>) =>
          <text fg={context.theme.text.muted}>{answer().option} · {answer().author === "user" ? "User" : "Coordinator"}</text>}
      </Show>
      <Show when={props.card.state === "retired"}><text fg={context.theme.text.muted}>Retired</text></Show>
    </box>
  )
}

function CoordinatorCards(props: { owner: string }) {
  const context = usePlugin()
  const [cards, setCards] = createSignal<Awaited<ReturnType<typeof coordinatorCards>>>([])
  let refreshNow = async () => {}
  createEffect(() => {
    const owner = props.owner
    const stop = new AbortController()
    let offset = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let refreshing = false
    setCards([])
    async function refresh() {
      if (refreshing || stop.signal.aborted) return
      refreshing = true
      clearTimeout(timer)
      try {
        const result = await refreshCoordinatorCards(owner, stop.signal, offset)
        if (!stop.signal.aborted) {
          offset = result.next
          setCards(result.cards)
        }
      } catch { /* Leave the last good display available. */ }
      finally { refreshing = false }
      if (!stop.signal.aborted) timer = setTimeout(() => void refresh(), 5_000)
    }
    refreshNow = refresh
    void refresh()
    onCleanup(() => { stop.abort(); clearTimeout(timer) })
  })
  async function answer(target: Target, id: string, option: string) {
    const route = context.ui.router.current()
    if (route.type !== "session" || route.sessionID !== props.owner) return
    try { await userChoice(route.sessionID, target, id, option) } finally { await refreshNow() }
  }
  const pending = () => cards().filter(item => item.card.state === "open")
  const visible = () => pending().length ? pending().slice(0, visibleQuestionLimit) : cards().filter(item => item.card.state !== "open").slice(-1)
  return (
    <Show when={visible().length}>
      <box height={visible().length + Number(pending().length > visibleQuestionLimit)} flexShrink={0} overflow="hidden">
        <For each={visible()}>{item => {
          const attention = item.card.state === "open" ? questionAttention(item.card) : undefined
          return (
            <box height={1} flexShrink={0} flexDirection="row" gap={1} overflow="hidden">
              <text flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none" truncate
                fg={context.theme.text.muted}>{questionCode(item.card)} {attention ? `${attention} · ` : ""}{item.title} · {item.card.text}</text>
              <Show when={item.card.state === "open"} fallback={<text wrapMode="none" truncate>
                {item.card.answer ? `${item.card.answer.option} · ${item.card.answer.author === "coordinator" ? "Coordinator" : "User"}` : "Retired"}
              </text>}>
                <text width={9} flexShrink={0} wrapMode="none" selectable={false} onMouseUp={click(() => void (async () => {
                  const route = context.ui.router.current()
                  if (route.type !== "session" || route.sessionID !== props.owner) return
                  const option = await context.ui.dialog.select({ title: attention ? `${attention} · ${item.card.text}` : item.card.text,
                    options: item.card.options.map(value => ({ title: value, value })) })
                  if (option && route.sessionID === props.owner) {
                    try { await answer(item.target, item.card.id, option) }
                    catch (error) { context.ui.toast.show({ variant: "error", message: error instanceof Error ? error.message : "Could not answer" }) }
                  }
                })())}>[Options]</text>
              </Show>
              <text width={10} flexShrink={0} fg={context.theme.text.muted} wrapMode="none">· /threads</text>
            </box>
          )
        }}</For>
        <Show when={pending().length > visibleQuestionLimit}>
          <text height={1} fg={context.theme.text.muted} wrapMode="none" truncate>
            {pending().length - visibleQuestionLimit} more open in /threads
          </text>
        </Show>
      </box>
    </Show>
  )
}

function PanelHeader(props: { title: string, close: () => void, back?: () => void }) {
  const context = usePlugin()
  return (
    <box flexDirection="row" height={1} flexShrink={0} gap={1}>
      <Show when={props.back}>
        <text flexShrink={0} selectable={false} onMouseUp={click(() => props.back?.())}>[Back]</text>
      </Show>
      <text flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none" truncate fg={context.theme.text.base}>
        <strong>{props.title}</strong>
      </text>
      <text flexShrink={0} wrapMode="none" selectable={false} fg={context.theme.text.muted}
        onMouseUp={click(props.close)}>Close · esc</text>
    </box>
  )
}

function ThreadView(props: { owner: string, thread: Worker, back: () => void, close: () => void, focusPane: () => void, drafts: Drafts }) {
  const context = usePlugin()
  const [contents, setContents] = createSignal<Awaited<ReturnType<typeof threadView>>>()
  const [sending, setSending] = createSignal(false)
  const [draftError, setDraftError] = createSignal<string>()
  const openCards = createMemo(() => contents()?.cards.filter(card => card.state === "open") ?? [])
  const controller = new AbortController()
  const key = `${props.owner}/${workerKey(props.thread)}`
  const originalDraft = props.drafts.get(key)
  let editor: TextareaRenderable | undefined
  let refreshing = false
  function saveDraft() {
    setDraftError(undefined)
    if (!editor) return
    const text = editor.plainText
    const previous = props.drafts.get(key)
    if (previous?.text === text) return
    props.drafts.delete(key)
    if (!text) return
    if (props.drafts.size >= 64) props.drafts.delete(props.drafts.keys().next().value!)
    props.drafts.set(key, { text, cards: previous?.cards ?? openCards().map(card => card.id) })
  }
  function selected() {
    return !controller.signal.aborted && context.ui.panel.current()?.sessionID === props.owner
  }
  async function refresh() {
    if (!selected() || refreshing) return
    refreshing = true
    try {
      const view = await threadView(props.owner, props.thread, controller.signal)
      if (selected()) setContents(previous => !view.connected && previous?.binding === view.binding
        ? { ...view, conversation: previous.conversation } : view)
    } catch {
      if (selected()) setContents(undefined)
    }
    finally { refreshing = false }
  }
  const timer = setInterval(() => void refresh(), 5_000)
  createEffect(() => onCleanup(trackThreadView(props.owner, props.thread.worker)))
  onCleanup(() => { clearInterval(timer); controller.abort() })
  void refresh()
  async function send() {
    const text = editor?.plainText
    if (!selected() || sending() || !text?.trim()) return
    const previous = props.drafts.get(key) ?? originalDraft
    const submission = { id: previous?.text === text && previous.id ? previous.id : draftID(), text, cards: previous?.cards ?? [] }
    props.drafts.set(key, submission)
    setSending(true)
    try {
      await threadChat(props.owner, props.thread, submission.id, text, submission.cards)
      if (props.drafts.get(key) === submission) {
        props.drafts.delete(key)
        if (selected() && editor?.plainText === text) editor.clear()
      }
    } catch (error) {
      if (selected() && props.drafts.get(key) === submission && editor?.plainText === text) {
        setDraftError(error instanceof Error ? error.message : "Could not send")
      }
    } finally {
      setSending(false)
      void refresh()
    }
  }
  return (
    <box flexGrow={1} paddingX={1}>
      <PanelHeader title={threadTitle(props.thread)} back={props.back} close={props.close} />
      <Show when={contents()?.connected === false}>
        <text>{contents()?.conversation.length ? "Worker unavailable · showing last readable text" : "Worker unavailable · showing saved cards"}</text>
      </Show>
      <Show when={contents()?.incomplete || contents()?.older}>
        <text flexShrink={0} fg={context.theme.text.muted}>
          {contents()?.incomplete ? "Some conversation history could not be read." : "Showing recent text · older history omitted."}
        </text>
      </Show>
      <scrollbox flexGrow={1} flexShrink={1} minHeight={0} stickyScroll stickyStart="bottom">
        <For each={contents()?.conversation}>{message => <text>{message.role}: {message.text}</text>}</For>
        <For each={contents()?.cards}>{card => <QuestionCard card={card} choose={async option => {
          if (selected()) try { await userChoice(props.owner, props.thread, card.id, option) } finally { await refresh() }
        }} />}</For>
      </scrollbox>
      <Show when={openCards().length > 0}>
        <box flexShrink={0} height={Math.min(openCards().length, visibleQuestionLimit) + 1} overflow="hidden">
          <text wrapMode="none" truncate>
            {openCards().length > visibleQuestionLimit
              ? `${openCards().length} open questions · name codes for bulk replies`
              : `${openCards().length} open ${openCards().length === 1 ? "question" : "questions"} · full cards above`}
          </text>
          <For each={openCards().slice(0, visibleQuestionLimit)}>{card => (
            <text height={1} flexShrink={0} wrapMode="none" truncate>{questionCode(card)} {card.text}</text>
          )}</For>
        </box>
      </Show>
      <Show when={draftError()}>
        <text height={1} flexShrink={0} wrapMode="none" truncate fg={context.theme.text.feedback.error.base}>{draftError()}</text>
      </Show>
      <textarea ref={node => { editor = node }} height={3} flexShrink={0} focused onContentChange={saveDraft}
        onMouseDown={click(() => {
          // Focus the host pane first, then the editor. Bubbling would focus the panel container again.
          props.focusPane()
          editor?.focus()
        })}
        initialValue={originalDraft?.text ?? ""}
        placeholder="Message this thread · Enter to send"
        keyBindings={[
          { name: "return", action: "submit" },
          { name: "kpenter", action: "submit" },
          { name: "return", shift: true, action: "newline" },
        ]}
        onSubmit={() => void send()} />
    </box>
  )
}

function ExchangeView(props: { owner: string, thread: Worker, back: () => void, close: () => void, focused: boolean }) {
  const context = usePlugin()
  const [history, setHistory] = createSignal<Awaited<ReturnType<typeof threadExchange>> | null>()
  const controller = new AbortController()
  const legacy = legacyAdmissions((sessionID, cursor, signal) => context.client.message.list(
    { sessionID, type: "assistant", limit: 24, ...(cursor ? { cursor } : { order: "desc" as const }) }, { signal }))
  let reading = false
  async function read() {
    if (reading || controller.signal.aborted) return
    reading = true
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)])
      const view = await threadExchange(props.owner, props.thread, signal, legacy)
      if (!controller.signal.aborted) setHistory(previous =>
        view.workerHistoryGap && previous?.binding === view.binding
          ? { ...view, rows: keepLatestReply(view.rows, previous.rows) } : view)
    } catch {
      if (!controller.signal.aborted) setHistory(null)
    } finally { reading = false }
  }
  const timer = setInterval(() => void read(), 5_000)
  onCleanup(() => { controller.abort(); clearInterval(timer) })
  void read()
  return (
    <box flexGrow={1} minHeight={0} paddingX={1} gap={1}>
      <PanelHeader title={`Exchange · ${threadTitle(props.thread)}`} back={props.back} close={props.close} />
      <text flexShrink={0} fg={context.theme.text.muted}>
        {history()?.incomplete ? "Some exchange history could not be read." :
          history()?.older ? "Verified exchange · older or unlinked history omitted." : "Verified assignments, follow-ups and linked replies."}
      </text>
      <Show when={history()?.connected === false}>
        <text flexShrink={0} fg={context.theme.text.muted}>Worker unavailable · showing host records</text>
      </Show>
      <Show when={!history()?.rows.length}>
        <text fg={context.theme.text.muted}>
          {history() === undefined ? "Reading exchange…" : history() === null ? "Exchange unavailable for this session." :
            "No verified exchange in recent history."}
        </text>
      </Show>
      <scrollbox flexGrow={1} minHeight={0} scrollX={false} focused={props.focused} stickyScroll stickyStart="bottom">
        <For each={history()?.rows}>{entry => (
          <box flexShrink={0} marginBottom={1}>
            <text fg={context.theme.text.muted}>{entry.label}</text>
            <text>{entry.text}</text>
          </box>
        )}</For>
      </scrollbox>
    </box>
  )
}

function Row(props: { worker: Worker, open: (target: Target) => void, resolve?: (target: Target) => void,
  id?: string, selected?: boolean }) {
  const context = usePlugin()
  const [hovered, setHovered] = createSignal(false)
  // Match the press and release on the same keyed row, even if a refresh moved it.
  let pressed: "open" | "resolve" | undefined
  function release(action: typeof pressed, run: () => void) {
    const chosen = pressed
    pressed = undefined
    if (chosen === action) run()
  }
  return (
    <box
      id={props.id}
      flexShrink={0}
      onMouseDown={click(() => { pressed = "open" })}
      onMouseUp={click(() => release("open", () => {
        const { worker, session } = props.worker
        props.open({ worker, session })
      }))}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => { pressed = undefined; setHovered(false) }}
      backgroundColor={hovered() || props.selected ? context.theme.background.raised.high : undefined}
    >
      <text selectable={false} fg={context.theme.text.base} wrapMode="none" truncate>
        {props.selected ? "› " : props.id ? "  " : ""}{threadTitle(props.worker)}
      </text>
      <Status worker={props.worker} action={
        <Show when={props.resolve && resolutionAction(props.worker) === "resolve"}>
          <text width={9} flexShrink={0} wrapMode="none" selectable={false} fg={context.theme.text.muted}
            onMouseDown={click(() => { pressed = "resolve" })}
            onMouseUp={click(() => release("resolve", () => {
              const { worker, session } = props.worker
              props.resolve?.({ worker, session })
            }))}>[Resolve]</text>
        </Show>
      } />
    </box>
  )
}

function Sidebar(props: { sessionID: string, open: (target?: Target) => void }) {
  const context = usePlugin()
  const { workers, refresh } = useWorkers(() => props.sessionID)
  const visible = createMemo(() => sidebarWorkers(workers() ?? []))
  const byKey = createMemo(() => new Map(visible().map(worker => [workerKey(worker), worker])))
  let confirming = false
  async function resolve(target: Target) {
    const owner = props.sessionID
    const key = workerKey(target)
    const worker = byKey().get(key)
    if (confirming || !worker || resolutionAction(worker) !== "resolve") return
    confirming = true
    function stillHere() {
      const route = context.ui.router.current()
      return route.type === "session" && route.sessionID === owner && props.sessionID === owner
    }
    try {
      const confirmed = await confirmResolve(context, worker)
      if (confirmed !== true || !stillHere()) return
      await updateAssignment(owner, target, "resolve", stillHere)
      refresh()
    } catch (error) {
      context.ui.toast.show({ variant: "error", message: error instanceof Error ? error.message : "Could not resolve assignment" })
    } finally { confirming = false }
  }
  function heading() {
    const list = workers()
    if (list === undefined) return "Threads unavailable"
    return `Threads · ${list ? visible().length : "…"}`
  }
  return (
    <box flexShrink={0}>
      <box flexDirection="row" justifyContent="space-between" onMouseUp={click(() => props.open())}>
        <text selectable={false} fg={context.theme.text.base}>{heading()}</text>
        <text selectable={false} fg={context.theme.text.muted}>/threads</text>
      </box>
      <For each={[...byKey().keys()]}>{key => (
        <Show when={byKey().get(key)}>
          {(worker: Accessor<Worker>) => <Row worker={worker()} open={props.open} resolve={target => void resolve(target)} />}
        </Show>
      )}</For>
    </box>
  )
}

function Details(props: { worker: Worker }) {
  const context = usePlugin()
  const text = () => context.theme.text
  return (
    <box flexShrink={0} gap={1}>
      <box>
        <text fg={text().base}><strong>{threadTitle(props.worker)}</strong></text>
        <Status worker={props.worker} />
        <text fg={text().muted}>{props.worker.worker} · {props.worker.status}</text>
        <text fg={text().muted}>{props.worker.session}</text>
        <text fg={text().muted}>{context.ui.format.path(props.worker.project)} · {props.worker.model || "No model"}</text>
      </box>
      <Show when={props.worker.headline && props.worker.headline !== threadTitle(props.worker)}>
        <text fg={text().base}>{props.worker.headline}</text>
      </Show>
      <Show when={props.worker.pitch}>
        <text fg={text().base}>{props.worker.pitch}</text>
      </Show>
      <Show when={props.worker.measurements}>
        <text fg={text().base}>{props.worker.measurements}</text>
      </Show>
      <Show when={props.worker.tasks.length}>
        <box>
          <For each={props.worker.tasks}>
            {task => (
              <text fg={task.status === "completed" ? text().muted : text().base}>
                {taskLabels[task.status]} · {task.subject}
              </text>
            )}
          </For>
        </box>
      </Show>
      <Show when={!props.worker.pitch && !props.worker.measurements && !props.worker.tasks.length}>
        <text fg={text().muted}>No sidecar output available.</text>
      </Show>
    </box>
  )
}

function Panel(props: { panel: PanelInput, first?: Target, drafts: Drafts }) {
  const context = usePlugin()
  const { workers, refresh } = useWorkers(() => props.panel.sessionID)
  const [view, setView] = createSignal<"list" | "details" | "conversation" | "exchange">(props.first ? "details" : "list")
  const [focusKey, setFocusKey] = createSignal(props.first && workerKey(props.first))
  const [filter, setFilter] = createSignal("")
  const ordered = createMemo(() => orderedWorkers(workers() ?? []))
  const byKey = createMemo(() => new Map(ordered().map(worker => [workerKey(worker), worker])))
  const visible = createMemo(() => matchingWorkers(ordered(), filter()))
  const focusedIndex = createMemo(() => visible().findIndex(worker => workerKey(worker) === focusKey()))
  const current = () => byKey().get(focusKey() ?? "")
  const focused = () => visible()[focusedIndex()]
  let scroll: ScrollBoxRenderable | undefined
  createEffect(() => {
    if (!focusKey() && visible().length) setFocusKey(workerKey(visible()[0]))
  })
  createEffect(() => {
    if (view() === "list" && focusedIndex() >= 0) scroll?.scrollChildIntoView(`thread-${focusKey()}`)
  })
  function move(offset: 1 | -1) {
    const index = focusedIndex()
    const items = visible()
    if (!items.length) return
    const next = index < 0 ? (offset > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, index + offset))
    setFocusKey(workerKey(items[next]))
  }
  function details(target: Target) {
    setFocusKey(workerKey(target))
    setView("details")
  }
  function back() {
    setView(view() === "details" ? "list" : "details")
  }
  const options = createMemo(() => ordered().flatMap(worker => {
    const action = resolutionAction(worker)
    if (!action) return []
    const label = action === "resolve" ? "Resolve" : "Reopen"
    return [{ title: `${label} · ${worker.worker.slice(6)} · ${threadTitle(worker)}`, value: { worker, action } }]
  }))
  const [saving, setSaving] = createSignal(false)
  const [dialogOpen, setDialogOpen] = createSignal(false)
  let alive = true
  onCleanup(() => { alive = false })
  function stillHere(owner: string) {
    const route = context.ui.router.current()
    return alive && route.type === "session" && route.sessionID === owner && props.panel.sessionID === owner &&
      context.ui.panel.current()?.name === panelName
  }
  async function dialog<Value>(open: () => Promise<Value>) {
    setDialogOpen(true)
    try { return await open() }
    finally { setDialogOpen(false) }
  }
  async function changeAssignment(worker: Worker, action: ResolutionAction) {
    if (saving()) return
    const owner = props.panel.sessionID
    setSaving(true)
    try {
      if (action === "resolve" && await dialog(() => confirmResolve(context, worker)) !== true) return
      if (stillHere(owner)) await updateAssignment(owner, worker, action, () => stillHere(owner))
    } catch (error) {
      context.ui.toast.show({ variant: "error", message: error instanceof Error ? error.message : "Could not update assignment" })
    } finally {
      setSaving(false)
      if (stillHere(owner)) refresh()
    }
  }
  async function chooseAssignment() {
    if (saving() || !options().length || dialogOpen()) return
    const owner = props.panel.sessionID
    const choice = await dialog(() => context.ui.dialog.select({ title: "Resolve or reopen an assignment", options: options() }))
    if (choice && stillHere(owner)) await changeAssignment(choice.worker, choice.action)
  }
  async function find() {
    const owner = props.panel.sessionID
    const next = await dialog(() => context.ui.dialog.prompt({
      title: "Find threads", description: "Match title, ID or state. Empty shows all assignments.", value: filter(),
    }))
    if (next !== undefined && stillHere(owner)) {
      setFilter(next.trim())
      if (!focused()) setFocusKey(visible()[0] && workerKey(visible()[0]))
    }
  }
  const listKeys = () => view() === "list" && props.panel.focused
  const detailKeys = () => view() === "details" && props.panel.focused
  context.keymap.layer(() => ({ enabled: () => !dialogOpen(), commands: [
    { bind: "escape", run: props.panel.close },
    { bind: "alt+up", enabled: () => view() !== "list", run: back },
    { bind: "up", enabled: listKeys, run: () => move(-1) },
    { bind: "down", enabled: listKeys, run: () => move(1) },
    { bind: "return", enabled: listKeys, run: () => { const worker = focused(); if (worker) details(worker) } },
    { bind: "f", enabled: listKeys, run: find },
    { bind: "r", enabled: () => listKeys() || detailKeys(), run: chooseAssignment },
    { bind: "o", enabled: detailKeys, run: () => { if (current()) setView("conversation") } },
    { bind: "e", enabled: detailKeys, run: () => { if (current()) setView("exchange") } },
  ] }))
  return (
    <Switch>
      <Match when={view() === "list"}>
        <box flexGrow={1} minHeight={0} paddingX={1} gap={1}>
          <PanelHeader title="Threads" close={props.panel.close} />
          <box flexDirection="row" flexWrap="wrap" flexShrink={0} gap={1}>
            <text fg={context.theme.text.muted}>↑↓ Select · Enter Details</text>
            <text selectable={false} onMouseUp={click(find)}>Find · f</text>
            <Show when={options().length}>
              <text selectable={false} onMouseUp={click(chooseAssignment)}>{saving() ? "Saving…" : "Resolve or reopen · r"}</text>
            </Show>
          </box>
          <Show when={filter()}>
            <box flexDirection="row" flexShrink={0} gap={1}>
              <text flexGrow={1} minWidth={0} truncate wrapMode="none">Filter: {filter()}</text>
              <text flexShrink={0} selectable={false} onMouseUp={click(() => setFilter(""))}>[Clear]</text>
            </box>
          </Show>
          <Show when={!visible().length}>
            <text fg={context.theme.text.muted}>{workers() === null ? "Reading threads…" :
              !workers() ? "Threads unavailable." : filter() ? "No matching threads." : "No threads for this session."}</text>
          </Show>
          <scrollbox ref={node => { scroll = node }} flexGrow={1} minHeight={0} scrollX={false} focused={props.panel.focused}>
            <For each={visible().map(workerKey)}>{key => (
              <Show when={byKey().get(key)}>
                {(worker: Accessor<Worker>) => <Row id={`thread-${key}`} worker={worker()}
                  selected={focusKey() === key} open={details} />}
              </Show>
            )}</For>
          </scrollbox>
        </box>
      </Match>
      <Match when={current() && view() === "conversation"}>
        <ThreadView owner={props.panel.sessionID} thread={current()!} drafts={props.drafts}
          back={back} close={props.panel.close} focusPane={() => {
            if (!props.panel.focused) props.panel.focus()
          }} />
      </Match>
      <Match when={current() && view() === "exchange"}>
        <ExchangeView owner={props.panel.sessionID} thread={current()!}
          back={back} close={props.panel.close} focused={props.panel.focused} />
      </Match>
      <Match when={view() !== "list"}>
        <box flexGrow={1} minHeight={0} paddingX={1} gap={1}>
          <PanelHeader title={current() ? `Details · ${threadTitle(current()!)}` : "Details"} back={back} close={props.panel.close} />
          <Show when={current()} fallback={<text>{workers() === null ? "Reading thread…" : "Thread unavailable."}</text>}>
            {(worker: Accessor<Worker>) => <>
              <box flexDirection="row" flexWrap="wrap" flexShrink={0} gap={1}>
                <text selectable={false} onMouseUp={click(() => setView("conversation"))}>Conversation · o</text>
                <text selectable={false} onMouseUp={click(() => setView("exchange"))}>Coordinator exchange · e</text>
                <Show when={resolutionAction(worker())}>
                  {(action: Accessor<ResolutionAction>) => <text selectable={false}
                    onMouseUp={click(() => changeAssignment(worker(), action()))}>
                    {saving() ? "Saving…" : action() === "resolve" ? "[Resolve]" : "[Reopen]"}
                  </text>}
                </Show>
              </box>
              <scrollbox flexGrow={1} minHeight={0} scrollX={false} focused={props.panel.focused}>
                <Details worker={worker()} />
              </scrollbox>
            </>}
          </Show>
        </box>
      </Match>
    </Switch>
  )
}

export default Plugin.define({
  id: "ocbox.tui",
  setup(context) {
    const [first, setFirst] = createSignal<{ owner: string, target: Target }>()
    const drafts: Drafts = new Map()
    function open(target?: Target) {
      const route = context.ui.router.current()
      setFirst(route.type === "session" && target ? { owner: route.sessionID, target } : undefined)
      context.ui.panel.open(panelName)
    }
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: panelName, title: "Show threads", group: "ocfleet", palette: true,
        slash: { name: "threads", aliases: ["workers"] }, enabled: () => context.ui.router.current().type === "session",
        run: () => open(),
      }],
    }))
    const sidebar = context.ui.slot({
      prepend: "sidebar.content",
      render: input => (
        <Show when={context.ui.panel.current()?.sessionID !== input.sessionID}>
          <Sidebar sessionID={input.sessionID} open={open} />
        </Show>
      ),
    })
    const panel = context.ui.slot({
      append: "session.panel",
      render: input => (
        <Show when={input.name === panelName && input.sessionID} keyed>
          {(owner: string) => <Panel panel={input} first={first()?.owner === owner ? first()?.target : undefined} drafts={drafts} />}
        </Show>
      ),
    })
    const questions = context.ui.slot({
      append: "session.composer.top",
      render: input => <CoordinatorCards owner={input.sessionID} />,
    })
    return () => {
      sidebar()
      panel()
      questions()
    }
  },
})
