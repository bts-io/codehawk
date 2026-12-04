import type { BrowserBypass } from "./flows-preview.ts";
import type { Readable, Writable } from "node:stream";
import type { SandboxChild, SandboxSpawn } from "./child-sandbox.ts";
import type { FlowAction, SignInConfig, TestUser } from "./flows-spec.ts";

export interface Locator {
  first(): Locator;
  or(other: Locator): Locator;
  fill(value: string, options?: { timeout?: number }): Promise<unknown>;
  click(options?: { timeout?: number }): Promise<unknown>;
  waitFor(options?: { timeout?: number; state?: string }): Promise<unknown>;
  innerText(options?: { timeout?: number }): Promise<string>;
  ariaSnapshot(options?: { timeout?: number }): Promise<string>;
}
export interface RouteResponse { status(): number; headers(): Record<string, string> }
export interface Route { request(): { url(): string; headers(): Record<string, string> }; fetch(options: { timeout: number; headers?: Record<string, string>; maxRedirects?: number }): Promise<RouteResponse>; fulfill(options: { response: RouteResponse }): Promise<unknown>; continue(options?: unknown): Promise<unknown>; abort(): Promise<unknown> }
export interface BrowserRequest { url(): string; method(): string; resourceType(): string; failure(): { errorText?: string } | null }
export interface BrowserResponse { status(): number; request(): BrowserRequest; url(): string }
export interface ConsoleMessage { type(): string; text(): string; location?(): { url?: string; lineNumber?: number; columnNumber?: number } }
interface BrowserEvents { console: (message: ConsoleMessage) => void; requestfailed: (request: BrowserRequest) => void; response: (response: BrowserResponse) => void }
export interface BrowserPage {
  route(pattern: string, handler: (route: Route) => Promise<void>): Promise<unknown>;
  unroute(pattern: string): Promise<unknown>;
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  getByLabel(label: string, options?: { exact?: boolean }): Locator;
  getByRole(role: string, options: { name: string }): Locator;
  getByText(text: string): Locator;
  locator(selector: string): Locator;
  waitForURL(match: (url: URL) => boolean, options?: { timeout?: number }): Promise<unknown>;
  waitForLoadState(state: string, options?: { timeout?: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<unknown>;
  keyboard: { press(key: string): Promise<unknown> };
  url(): string;
  title(): Promise<string>;
  screenshot(options: { path: string; fullPage: boolean }): Promise<unknown>;
  video(): { path(): Promise<string> } | null;
  on?<T extends keyof BrowserEvents>(event: T, handler: BrowserEvents[T]): unknown;
}
export type FlowPage = Omit<BrowserPage, "screenshot" | "video" | "on">;
export interface BrowserContext { route?(pattern: string, handler: (route: Route) => Promise<void>): Promise<unknown>; newPage(): Promise<BrowserPage>; close(): Promise<unknown> }
export interface BrowserInstance { newContext(options: { baseURL: string; viewport: { width: number; height: number }; recordVideo: { dir: string; size: { width: number; height: number } } }): Promise<BrowserContext>; close(): Promise<unknown> }
export interface Chromium { launch(): Promise<BrowserInstance> }
export interface BrowserChild extends SandboxChild { stdin?: Writable | null; stdout?: Readable | null; stderr?: Readable | null }
export type BrowserSpawn = (file: Parameters<SandboxSpawn>[0], args: string[], options: Parameters<SandboxSpawn>[2]) => BrowserChild;
export interface ConsoleEvidence { text: string; url: string; line: number | null; column: number | null }
export interface NetworkEvidence { kind: string; method: string; url: string; status: number | null; error: string }
export interface BrowserRecording { videoPath: string | null; screenshotPath: string | null; consoleErrors: ConsoleEvidence[]; networkFailures: NetworkEvidence[] }
export interface PageState { url: string; title: string; snapshot: string }
export interface BrowserWorker { launch(): Promise<unknown>; startFlow(params: { baseUrl: string; dir: string; bypass?: BrowserBypass | null }): Promise<unknown>; signIn(params: { signIn: SignInConfig; user: TestUser }): Promise<unknown>; readPage(): Promise<PageState>; perform(params: { action: FlowAction; baseUrl: string }): Promise<string>; finishFlow(): Promise<BrowserRecording>; close(): Promise<void> }

export interface ReadinessOptions { fetch?: (url: string | URL | Request, init: RequestInit) => Promise<{ status: number; body?: { cancel(): Promise<unknown> } | null }>; attempts?: number; timeoutMs?: number; requestTimeoutMs?: number; intervalMs?: number; check?: () => void; sleep?: (ms: number) => unknown }
