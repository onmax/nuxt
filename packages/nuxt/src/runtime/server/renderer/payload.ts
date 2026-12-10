import { stringify, uneval } from 'devalue'
import { isReactive, isReadonly, isShallow, reactive, shallowReactive, toRaw } from 'vue'
import type { Script } from 'unhead/types'

import type { NuxtPayload, NuxtSSRContext } from '#app/types'
import { buildId } from '#internal/nuxt/paths'
import type { CachedResponse, RendererEvent } from './runtime'
import { rendererDiagnostics } from './diagnostics'

import { NUXT_NO_SSR, appId, multiApp } from 'nuxt/internal/renderer-config'

const isProxy = (globalThis as any).process?.getBuiltinModule?.('node:util')?.types?.isProxy as ((value: unknown) => boolean) | undefined

export function renderPayloadResponse (ssrContext: NuxtSSRContext, event: RendererEvent): CachedResponse {
  return {
    body: encodeForwardSlashes(stringify(sortContainers(splitPayload(ssrContext).payload), ssrContext['~payloadReducers'])),
    status: event.res.status || 200,
    statusText: event.res.statusText || '',
    headers: {
      'content-type': 'application/json;charset=utf-8',
      'x-powered-by': 'Nuxt',
    },
  }
}

export function renderPayloadJsonScript (opts: { ssrContext: NuxtSSRContext, data?: any, src?: string }): Script[] {
  const plainJson = opts.data ? trySerializePlainJson(opts.data, opts.ssrContext['~payloadReducers']) : undefined
  const contents = plainJson ?? (opts.data
    ? encodeForwardSlashes(stringify(sortContainers(omitEmptyContainers(opts.data)), opts.ssrContext['~payloadReducers']))
    : '')
  if (import.meta.dev) {
    warnOnLargePayload(opts.ssrContext, opts.data, contents.length)
  }
  const payload: Script = {
    'type': 'application/json',
    'innerHTML': contents,
    'data-nuxt-data': appId,
    'data-ssr': !(NUXT_NO_SSR || opts.ssrContext.noSSR),
  }
  if (!multiApp) {
    payload.id = '__NUXT_DATA__'
  }
  if (plainJson !== undefined) {
    payload['data-nuxt-payload-format'] = 'json'
  }
  if (opts.src) {
    payload['data-src'] = opts.src
  }
  const config = uneval(opts.ssrContext.config)
  return [
    payload,
    {
      innerHTML: multiApp
        ? `window.__NUXT__=window.__NUXT__||{};window.__NUXT__[${JSON.stringify(appId)}]={config:${config}}`
        : `window.__NUXT__={};window.__NUXT__.config=${config}`,
    },
  ]
}

const BUILTIN_PAYLOAD_REDUCER = Symbol.for('nuxt.builtinPayloadReducer')
const BUILTIN_REDUCER_ORDER: Record<string, number> = {
  NuxtError: 0,
  EmptyShallowRef: 1,
  EmptyRef: 2,
  ShallowRef: 3,
  ShallowReactive: 4,
  Ref: 5,
  Reactive: 6,
  Island: 7,
}

function hasCustomReducers (reducers: NuxtSSRContext['~payloadReducers'] | undefined): boolean {
  if (!reducers) { return false }
  if (typeof reducers !== 'object' || isProxy?.(reducers)) { return true }
  const proto = Object.getPrototypeOf(reducers)
  if (proto !== Object.prototype && proto !== null) { return true }
  let lastOrder = -1
  for (const key of Reflect.ownKeys(reducers)) {
    if (typeof key !== 'string') { return true }
    const order = BUILTIN_REDUCER_ORDER[key]
    if (order === undefined || order <= lastOrder) { return true }
    const desc = Object.getOwnPropertyDescriptor(reducers, key)
    if (!desc || !desc.enumerable || desc.get || desc.set) { return true }
    const fn = desc.value
    if (typeof fn !== 'function' || isProxy?.(fn) || !(fn as unknown as Record<symbol, unknown>)[BUILTIN_PAYLOAD_REDUCER]) {
      return true
    }
    lastOrder = order
  }
  return false
}

function hasVueFlag (obj: object): boolean {
  return Object.getOwnPropertyDescriptor(obj, '__v_isRef') !== undefined
    || Object.getOwnPropertyDescriptor(obj, '__v_isReactive') !== undefined
    || Object.getOwnPropertyDescriptor(obj, '__v_isReadonly') !== undefined
    || Object.getOwnPropertyDescriptor(obj, '__v_isShallow') !== undefined
    || Object.getOwnPropertyDescriptor(obj, '__v_skip') !== undefined
}

function isPlainJson (value: unknown, seen: Set<object>): boolean {
  if (value === null) { return true }
  const type = typeof value
  if (type === 'string' || type === 'boolean') { return true }
  if (type === 'number') {
    return Number.isFinite(value) && (value !== 0 || 1 / (value as number) > 0)
  }
  if (type !== 'object') { return false }

  const obj = value as object
  if (isProxy!(obj) || hasVueFlag(obj)) { return false }
  if (seen.has(obj)) { return false }
  seen.add(obj)

  if (Array.isArray(obj)) {
    if (Object.getPrototypeOf(obj) !== Array.prototype) { return false }
    if ('toJSON' in obj || '__nuxt_island' in obj || Object.getOwnPropertySymbols(obj).length > 0) { return false }
    const len = obj.length
    if (Object.keys(obj).length !== len) { return false }
    for (let i = 0; i < len; i++) {
      const desc = Object.getOwnPropertyDescriptor(obj, i)
      if (!desc || !desc.enumerable || desc.get || desc.set) { return false }
      if (!isPlainJson(desc.value, seen)) { return false }
    }
    return true
  }

  if (Object.getPrototypeOf(obj) !== Object.prototype) { return false }
  if ('toJSON' in obj || '__nuxt_island' in obj || Object.getOwnPropertySymbols(obj).length > 0) { return false }

  for (const key of Object.keys(obj)) {
    if (key === '__proto__') { return false }
    const desc = Object.getOwnPropertyDescriptor(obj, key)
    if (!desc || desc.get || desc.set) { return false }
    if (!isPlainJson(desc.value, seen)) { return false }
  }
  return true
}

const ESCAPE_JSON_RE = /[<>/\u2028\u2029]/g
const JSON_ESCAPES: Record<string, string> = {
  '<': '\\u003C',
  '>': '\\u003E',
  '/': '\\u002F',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
}

function escapeJson (str: string): string {
  return str.replace(ESCAPE_JSON_RE, ch => JSON_ESCAPES[ch]!)
}

/**
 * Side-effect-free fast path for inline `#__NUXT_DATA__` payloads that contain only plain
 * JSON values, built-in reducers in default order, and standard Nuxt reactive containers.
 * Returns `undefined` (without invoking any user getters or traps) when `devalue.stringify`
 * is required.
 */
function trySerializePlainJson (data: unknown, reducers: NuxtSSRContext['~payloadReducers'] | undefined): string | undefined {
  if (!isProxy || !data || typeof data !== 'object' || Array.isArray(data)) { return }
  if (hasCustomReducers(reducers)) { return }

  let raw: Record<string, unknown>
  if (isProxy(data)) {
    if (isReadonly(data) || !isReactive(data) || !isShallow(data)) { return }
    raw = toRaw(data) as Record<string, unknown>
    if (isProxy(raw) || shallowReactive(raw) !== data) { return }
  } else {
    if (hasVueFlag(data)) { return }
    raw = data as Record<string, unknown>
  }

  if (Object.getPrototypeOf(raw) !== Object.prototype) { return }
  if ('toJSON' in raw || '__nuxt_island' in raw || Object.getOwnPropertySymbols(raw).length > 0) { return }

  for (const key of PAYLOAD_CONTAINERS) {
    const desc = Object.getOwnPropertyDescriptor(raw, key)
    if (desc && !desc.enumerable) { return }
  }

  const seen = new Set<object>()
  seen.add(raw)
  if (raw !== data) {
    seen.add(data)
  }

  // Validate cheap/bail-prone root entries (`once`, `_errors`, primitives) before scanning `data`
  const rootKeys = Object.keys(raw)
  const deferredContainers: Array<[key: 'data' | 'state', value: object]> = []
  const prepared: Record<string, unknown> = {}

  for (const key of rootKeys) {
    if (key === '__proto__') { return }
    const desc = Object.getOwnPropertyDescriptor(raw, key)
    if (!desc || desc.get || desc.set) { return }
    const value = desc.value

    if (key === 'prerenderedAt' && value === undefined) {
      continue
    }

    if ((key === 'data' || key === 'state' || key === 'once' || key === '_errors') && value && typeof value === 'object') {
      if (key === 'once') {
        if (isProxy(value) || Object.getPrototypeOf(value) !== Set.prototype || Object.getOwnPropertyNames(value).length > 0) { return }
        if ((value as Set<unknown>).size === 0) { continue }
        return
      }
      if (!isProxy(value) && value instanceof Set) {
        if (Object.getPrototypeOf(value) !== Set.prototype || Object.getOwnPropertyNames(value).length > 0) { return }
        if (value.size === 0) { continue }
        return
      }
      if (key === 'data' || key === 'state') {
        deferredContainers.push([key, value])
        continue
      }
      const serializedErrors = preparePlainContainer(value, true, reducers, seen, true)
      if (serializedErrors === false) { return }
      if (serializedErrors !== undefined) {
        prepared[key] = serializedErrors
      }
      continue
    }

    if (!isPlainJson(value, seen)) { return }
    prepared[key] = value
  }

  for (const [key, value] of deferredContainers) {
    const serialized = preparePlainContainer(value, key !== 'state', reducers, seen, false)
    if (serialized === false) { return }
    if (serialized !== undefined) {
      prepared[key] = serialized
    }
  }

  return escapeJson(JSON.stringify(prepared))
}

function preparePlainContainer (
  value: object,
  expectedShallow: boolean,
  reducers: NuxtSSRContext['~payloadReducers'] | undefined,
  seen: Set<object>,
  omitUndefined: boolean,
): Record<string, unknown> | undefined | false {
  let rawContainer: Record<string, unknown>
  let reactiveContainer = false
  if (isProxy!(value)) {
    if (isReadonly(value) || !isReactive(value) || isShallow(value) !== expectedShallow) { return false }
    rawContainer = toRaw(value) as Record<string, unknown>
    if (isProxy!(rawContainer)) { return false }
    if ((expectedShallow ? shallowReactive(rawContainer) : reactive(rawContainer)) !== value) { return false }
    reactiveContainer = true
  } else {
    if (hasVueFlag(value)) { return false }
    rawContainer = value as Record<string, unknown>
  }

  if (Object.getPrototypeOf(rawContainer) !== Object.prototype) { return false }
  if ('toJSON' in rawContainer || '__nuxt_island' in rawContainer || Object.getOwnPropertySymbols(rawContainer).length > 0) { return false }

  const keys = Object.keys(rawContainer)
  if (keys.length === 0) { return undefined }

  if (!reactiveContainer || !(expectedShallow ? reducers?.ShallowReactive : reducers?.Reactive)) {
    return false
  }
  if (seen.has(rawContainer) || (value !== rawContainer && seen.has(value))) { return false }
  seen.add(rawContainer)
  if (value !== rawContainer) {
    seen.add(value)
  }

  keys.sort()
  const sorted: Record<string, unknown> = {}
  let count = 0
  for (const k of keys) {
    if (k === '__proto__') { return false }
    const entryDesc = Object.getOwnPropertyDescriptor(rawContainer, k)
    if (!entryDesc || entryDesc.get || entryDesc.set) { return false }
    if (omitUndefined && entryDesc.value === undefined) { continue }
    if (!isPlainJson(entryDesc.value, seen)) { return false }
    sorted[k] = entryDesc.value
    count++
  }
  return count === 0 ? undefined : sorted
}

const PAYLOAD_CONTAINERS = ['data', 'state', 'once', '_errors'] as const

/** The client creates these containers itself, so empty ones are left out of the document. */
function omitEmptyContainers (data: Record<string, unknown>): Record<string, unknown> {
  let result = data
  for (const key of PAYLOAD_CONTAINERS) {
    const value = data[key]
    if (value && typeof value === 'object' && (value instanceof Set ? value.size === 0 : Object.keys(value).length === 0)) {
      if (result === data) { result = { ...data } }
      delete result[key]
    }
  }
  return result
}

/** Keys are added in the order async work settles, so they are sorted to keep the output stable. */
function sortContainers (data: Record<string, unknown>): Record<string, unknown> {
  const result = { ...data }
  for (const key of PAYLOAD_CONTAINERS) {
    const value = data[key]
    if (value instanceof Set) {
      result[key] = new Set([...value].sort())
    } else if (value && typeof value === 'object') {
      result[key] = withSortedKeys(value)
    }
  }
  return result
}

function withSortedKeys (container: object): object {
  const raw = toRaw(container) as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(raw).sort()) {
    sorted[key] = raw[key]
  }
  if (!isReactive(container)) { return sorted }
  return isShallow(container) ? shallowReactive(sorted) : reactive(sorted)
}

/**
 * Encode forward slashes as unicode escape sequences to prevent
 * Google from treating them as internal links and trying to crawl them.
 * @see https://github.com/nuxt/nuxt/issues/24175
 */
function encodeForwardSlashes (str: string): string {
  return str.replaceAll('/', '\\u002F')
}

const PAYLOAD_SIZE_WARNING_BYTES = 100 * 1024
const PAYLOAD_WARNING_CACHE_SIZE = 100
const warnedPayloadURLs = new Set<string>()

function formatPayloadSize (bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} kB`
}

export function getPayloadKeySizes (data: NuxtPayload['data'] | undefined, reducers: NuxtSSRContext['~payloadReducers']): Array<[string, number]> {
  const sizes: Array<[string, number]> = []
  for (const key in data) {
    try {
      sizes.push([key, stringify(data[key], reducers).length])
    } catch {
      // ignore entries that cannot be stringified on their own
    }
  }
  return sizes.sort((a, b) => b[1] - a[1])
}

function warnOnLargePayload (ssrContext: NuxtSSRContext, data: Partial<NuxtPayload> | undefined, size: number) {
  if (size <= PAYLOAD_SIZE_WARNING_BYTES || warnedPayloadURLs.has(ssrContext.url)) {
    return
  }
  if (warnedPayloadURLs.size >= PAYLOAD_WARNING_CACHE_SIZE) {
    warnedPayloadURLs.delete(warnedPayloadURLs.values().next().value!)
  }
  warnedPayloadURLs.add(ssrContext.url)
  const keys = getPayloadKeySizes(data?.data, ssrContext['~payloadReducers'])
    .slice(0, 5)
    .map(([key, keySize]) => `\`${key}\` (${formatPayloadSize(keySize)})`)
    .join('\n  - ')
  rendererDiagnostics.NUXT_E8006({ path: ssrContext.url, size: formatPayloadSize(size), keys: keys || undefined })
}

interface SplitPayload {
  initial: Omit<NuxtPayload, 'data' | 'prefetchLinks'>
  payload: {
    data?: NuxtPayload['data']
    prerenderedAt?: NuxtPayload['prerenderedAt']
    prefetchLinks?: NuxtPayload['prefetchLinks']
    buildId?: NuxtPayload['buildId']
  }
}

export function splitPayload (ssrContext: NuxtSSRContext): SplitPayload {
  const { data, prerenderedAt, prefetchLinks, ...initial } = ssrContext.payload
  const payload: SplitPayload['payload'] = { data, prerenderedAt, buildId }
  if (prefetchLinks?.length) {
    payload.prefetchLinks = prefetchLinks
  }
  return {
    initial: { ...initial, prerenderedAt },
    payload,
  }
}
