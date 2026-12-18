/**
 * The Psychoscript host surface Muninn's window half uses (contract 1.20).
 * The installed `@opencode/plugin` package's runtime entry is the server SDK;
 * the GUI half is provided by the Desktop host at runtime through CommonJS
 * `require("@opencode/plugin")` / `require("@opencode/ui")`, so the shapes are
 * declared locally, limited to what Muninn calls. Field-for-field these mirror
 * `gui-experimental/opencode.d.ts` in that package.
 */

interface Connection {
  readonly Connected: boolean
  Disconnect(): void
}

interface Signal<T extends unknown[] = []> {
  Connect(callback: (...args: T) => void): Connection
  Once(callback: (...args: T) => void): Connection
  Wait(): Promise<T extends [] ? void : T extends [infer Single] ? Single : T>
}

interface ScriptSignal<T extends unknown[] = []> extends Signal<T> {
  Fire(...args: T): void
  Version(): number
}

export interface TaskHandle {
  cancel(): void
}

/** The host's cooperative scheduler, a global in the Psychoscript runtime. */
interface TaskApi {
  spawn<A extends unknown[], R>(callback: (...args: A) => R, ...args: A): TaskHandle
  defer<A extends unknown[], R>(callback: (...args: A) => R, ...args: A): TaskHandle
  delay<A extends unknown[], R>(seconds: number, callback: (...args: A) => R, ...args: A): TaskHandle
  wait(seconds?: number): Promise<number>
  cancel(handle: TaskHandle): void
}

declare global {
  /** The host scheduler global; referenced bare at call sites (no import). */
  const task: TaskApi
}

interface Editor {
  Text(): string
  SetText(text: string): void
  Version(): number
  Focus(): void
  Blur(): void
  Focused(): boolean
  readonly Changed: Signal<[string]>
  readonly Submitted: Signal<[string]>
  readonly FocusChanged: Signal<[boolean]>
}

export interface UiEvent {
  kind: string
  text?: string
  checked?: boolean
  value?: string
  path?: string
  key?: string
}

/** An opaque host UI node built by a `ui.*` constructor. */
export type UiNode = unknown

type MemoVersion = string | number | boolean | null | undefined

interface View {
  readonly dark: boolean
  readonly reducedMotion: boolean
  Memo(key: string, version: MemoVersion, build: () => UiNode | null | undefined): UiNode | null
  Handler(callback: (event: UiEvent) => void): (event: UiEvent) => void
}

interface Contribution {
  Withdraw(): void
  Refresh(): void
}

export interface StoreValue<T> {
  Get(): T
  Set(value: T): void
  Version(): number
  readonly Changed: Signal<[T]>
}

export interface SessionInfo {
  id: string
  directory: string
  serverId?: string
  title?: string
  busy?: boolean
  projectId?: string
  version?: number
  messagesVersion?: number
}

interface ServerResponse {
  ok: boolean
  status: number
  json?: unknown
  text: string
  error?: string
}

interface ServerEvent {
  type: string
  data: unknown
  serverId: string
  directory?: string
}

interface ModelEntry {
  providerId: string
  modelId: string
  name: string
  providerName?: string
  integration?: string
}

interface ToastAction {
  label: string
  openUrl?: string
  revealPath?: string
  run?: () => void
  variant?: string
}

export interface ToastSpec {
  title: string
  description?: string
  variant?: "default" | "success" | "error" | "loading"
  icon?: string
  duration?: number
  persistent?: boolean
  actions?: ToastAction[]
}

export interface ToastHandle {
  Dismiss(): void
  Update(spec: ToastSpec): void
}

interface DialogConfirmSpec {
  title: string
  body?: string
  confirmLabel?: string
  cancelLabel?: string
  destructive?: boolean
}

export interface SessionsService {
  Get(sessionId: string, server?: string): SessionInfo | null
  List(options?: { server?: string; directory?: string }): SessionInfo[]
  Routed(): SessionInfo | null
  Changed: Signal<[SessionInfo]>
  RoutedChanged: Signal<[SessionInfo | undefined]>
}

export interface ServerService {
  RequestAsync(method: string, path: string, body?: unknown, options?: unknown): Promise<ServerResponse>
  RpcAsync(rpcId: string, method: string, input?: unknown, options?: unknown): Promise<ServerResponse>
  OnEvent(prefix: string, options?: unknown): Signal<[ServerEvent]>
  EncodeUri(text: string): string
  Connected: Signal<[boolean]>
}

export interface StoreService {
  Value<T>(name: string, defaultValue: T): StoreValue<T>
  SessionValue<T>(name: string, defaultValue: T): StoreValue<T>
  Memory<T>(name: string, initial: T): StoreValue<T>
}

export interface ToastService {
  Show(spec: ToastSpec): ToastHandle
  Info(title: string, description?: string): ToastHandle
  Success(title: string, description?: string): ToastHandle
  Error(title: string, description?: string): ToastHandle
}

export interface DialogService {
  ConfirmAsync(options: DialogConfirmSpec): Promise<boolean>
  AlertAsync(options: { title: string; body?: string; okLabel?: string }): Promise<void>
}

export interface LayoutService {
  TogglePanel(panelId: string, options?: unknown): void
  OpenPanel(panelId: string, options?: unknown): void
  ClosePanel(panelId: string, options?: unknown): void
  PanelState(panelId: string, sessionId?: string): string
  OpenSettings(pageId?: string): void
}

export interface SystemService {
  CopyText(text: string): void
  OpenExternal(url: string): void
  RandomId(): string
  Now(): number
}

export interface I18nService {
  T(key: string, args?: Record<string, string | number>): string
  Has(key: string): boolean
}

export interface AppService {
  readonly VisibilityChanged: Signal<[boolean]>
  Version(): string
}

interface MenuEntry {
  id?: string
  title?: string
  checked?: boolean
  enabled?: boolean
}

interface MenuOpenSpec {
  anchorKey?: string
  items: MenuEntry[]
  label?: string
  align?: string
  width?: number
}

export interface MenuService {
  OpenAsync(spec: MenuOpenSpec): Promise<string | null>
}

interface CommandsService {
  Run(commandId: string, input?: string): boolean
}

interface WindowServices {
  Sessions: SessionsService
  Server: ServerService
  Store: StoreService
  Toast: ToastService
  Dialog: DialogService
  Layout: LayoutService
  System: SystemService
  I18n: I18nService
  App: AppService
  Commands: CommandsService
}

interface CommandSpec {
  id: string
  title: string
  description?: string
  keywords?: string
  group?: string
  bind?: string
  slash?: { name: string; arguments?: boolean }
  run: (input?: string) => unknown
}

interface PanelProps {
  sessionId: string
  directory: string
  active: boolean
  placement: "side" | "mobile"
  width: number
  height: number
}

interface PanelSpec {
  id: string
  title: string
  description?: string
  icon?: string
  order?: number
  wide?: boolean
  first?: boolean
  fallback?: boolean
  mobile?: { title: string; order: number; kind: "tab" | "menu" | "drawer"; icon?: string }
  render: (view: View, props: PanelProps) => UiNode | null | undefined
  onFocus?: (props: PanelProps) => void
  onClose?: (props: PanelProps) => void
}

interface ComposerPillRow {
  id: string
  label: string
  icon?: string
  tone?: string
  detail?: string
  run?: () => void
}

interface ComposerPillView {
  label: string
  icon?: string
  tone?: string
  title?: string
  rows?: ComposerPillRow[]
}

interface ComposerPillSpec {
  id: string
  order?: number
  show: (props: { sessionId: string; directory: string }) => ComposerPillView | null | undefined
  renderMenu?: (view: View, props: { sessionId: string; directory: string }) => UiNode | null | undefined
  run?: (props: { sessionId: string; directory: string }) => void
}

interface MenuItemSpec {
  menu: string
  id: string
  title: string
  order?: number
  icon?: string
  opened?: (sessionId: string) => boolean
  run: (target?: string) => void
}

interface SettingEntry {
  id: string
  page: string
  title: string
  description?: string
  keywords?: string
}

interface SettingsPageSpec {
  id: string
  title: string
  description?: string
  icon?: string
  entries?: SettingEntry[]
  render: (view: View, props: { target?: string }) => UiNode | null | undefined
}

export interface WindowContext {
  readonly id: string
  readonly options: Readonly<Record<string, unknown>>
  CreateSignal<T extends unknown[] = []>(): ScriptSignal<T>
  CreateEditor(initial?: string): Editor
  GetService<S>(name: string): S
  AddCommand(spec: CommandSpec): Contribution
  AddPanel(spec: PanelSpec): Contribution
  AddComposerPill(spec: ComposerPillSpec): Contribution
  AddMenuItem(spec: MenuItemSpec): Contribution
  AddSettingsPage(spec: SettingsPageSpec): Contribution
  readonly Disposing: Signal<[string]>
  readonly FocusChanged: Signal<[boolean]>
}

/** `require("@opencode/plugin")` as the host provides it to a window half. */
interface PluginLibrary {
  readonly contract: string
  defineWindow(setup: (ctx: WindowContext) => void): unknown
}

export const plugin: PluginLibrary = require("@opencode/plugin") as PluginLibrary
export const ui: UiLibrary = require("@opencode/ui") as UiLibrary

type UiProps = Record<string, unknown>

interface UiLibrary {
  box(props: UiProps, children?: readonly unknown[]): UiNode
  row(props: UiProps, children?: readonly unknown[]): UiNode
  col(props: UiProps, children?: readonly unknown[]): UiNode
  frame(props: UiProps, children?: readonly unknown[]): UiNode
  spacer(props?: UiProps): UiNode
  divider(props?: UiProps): UiNode
  text(content: string | number, props?: UiProps): UiNode
  icon(name: string, props?: UiProps): UiNode
  button(props: UiProps): UiNode
  iconButton(props: UiProps): UiNode
  switch(props: UiProps): UiNode
  checkbox(props: UiProps): UiNode
  field(props: UiProps): UiNode
  select(props: UiProps): UiNode
  segmented(props: UiProps): UiNode
  loader(props?: UiProps): UiNode
  pill(props: UiProps): UiNode
  badge(props: UiProps): UiNode
  settingsRow(props: UiProps, control?: UiNode): UiNode
  settingsList(props: UiProps, rows: readonly unknown[]): UiNode
  each<T>(items: readonly T[], key: string | ((item: T, index: number) => string | number), version: string | ((item: T, index: number) => MemoVersion), build: (item: T, index: number) => UiNode): UiNode[]
  hex(color: string): string
}
