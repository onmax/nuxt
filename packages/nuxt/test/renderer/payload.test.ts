import { afterEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'devalue'
import { isReactive, isRef, isShallow, reactive, readonly, ref, shallowReactive, shallowRef, toRaw } from 'vue'
import type { NuxtSSRContext } from 'nuxt/app'

import { getPayloadKeySizes, renderPayloadJsonScript, renderPayloadResponse } from '../../src/runtime/server/renderer/payload.ts'
import type { RendererEvent } from '../../src/runtime/server/renderer/runtime.ts'

const BUILTIN_PAYLOAD_REDUCER = Symbol.for('nuxt.builtinPayloadReducer')

function markBuiltin<T extends (data: unknown) => unknown> (fn: T): T {
  ;(fn as unknown as Record<symbol, boolean>)[BUILTIN_PAYLOAD_REDUCER] = true
  return fn
}

function ssrContext (
  url = '/',
  payload?: Record<string, unknown>,
  extraReducers?: Record<string, (data: unknown) => unknown>,
  config: Record<string, unknown> = {},
) {
  return {
    url,
    payload,
    config,
    'runtimeConfig': { app: { buildId: 'test' } },
    '~payloadReducers': {
      NuxtError: markBuiltin((data: unknown) => {
        if (!data || typeof data !== 'object' || !('__nuxt_error' in data) || !('toJSON' in data) || typeof data.toJSON !== 'function') {
          return false
        }
        return data.toJSON()
      }),
      ShallowReactive: markBuiltin((data: unknown) => isReactive(data) && isShallow(data) && toRaw(data)),
      Ref: markBuiltin((data: unknown) => isRef(data) && data.value),
      Reactive: markBuiltin((data: unknown) => isReactive(data) && toRaw(data)),
      Island: markBuiltin((data: unknown) => Boolean(data && typeof data === 'object' && '__nuxt_island' in data) && (data as { __nuxt_island: unknown }).__nuxt_island),
      ...extraReducers,
    },
  } as unknown as NuxtSSRContext
}

const defaultRevivers = {
  NuxtError: (data: Record<string, unknown>) => ({ ...data, __revived_error: true }),
  ShallowReactive: (data: object) => shallowReactive(data),
  Reactive: (data: object) => reactive(data),
  Ref: (data: unknown) => ref(data),
  Island: (data: unknown) => ({ __revived_island: data }),
}

function createPayload (keys: string[]) {
  const shared = { shared: true }
  const payload = {
    data: shallowReactive<Record<string, unknown>>({}),
    state: reactive<Record<string, unknown>>({}),
    once: new Set<string>(),
    _errors: shallowReactive<Record<string, unknown>>({}),
  }
  for (const key of keys) {
    payload.data[key] = { key, shared }
    payload.state[`$s${key}`] = key
    payload.once.add(key)
    payload._errors[key] = undefined
  }
  return payload
}

describe('payload serialisation', () => {
  it('does not depend on the order payload keys were added in', () => {
    const script = (keys: string[]) => renderPayloadJsonScript({ ssrContext: ssrContext(), data: createPayload(keys) })[0]!.innerHTML
    expect(script(['b', 'a', 'c'])).toBe(script(['a', 'b', 'c']))
    expect(script(['c', 'a', 'b'])).toMatchInlineSnapshot(`"[{"data":1,"state":11,"once":13,"_errors":14},["ShallowReactive",2],{"a":3,"b":7,"c":9},{"key":4,"shared":5},"a",{"shared":6},true,{"key":8,"shared":5},"b",{"key":10,"shared":5},"c",["Reactive",12],{"$sa":4,"$sb":8,"$sc":10},["Set",4,8,10],["ShallowReactive",15],{"a":-1,"b":-1,"c":-1}]"`)
  })

  it('does not depend on the order payload data was added in for `_payload.json`', () => {
    const event = { res: {} } as RendererEvent
    const response = (keys: string[]) => renderPayloadResponse(ssrContext('/', createPayload(keys)), event).body
    expect(response(['b', 'a', 'c'])).toBe(response(['a', 'b', 'c']))
  })
})

describe('plain-JSON payload fast path', () => {
  it('serializes plain JSON inline payloads with format marker and escapes XSS / line-separator characters', () => {
    const payload = {
      data: shallowReactive({
        b: [1, 0, -42.5, true, false, null, 'hello'],
        a: {
          html: '</script><!-- -->',
          url: '/path/to/page',
          seps: 'line\u2028para\u2029end',
          nested: { ok: true },
        },
      }),
      state: reactive({
        $sb: { count: 2 },
        $sa: 'first',
      }),
      once: new Set<string>(),
      _errors: shallowReactive({ a: undefined, b: undefined }),
      prerenderedAt: undefined,
      serverRendered: true,
      path: '/test',
    }
    const [script] = renderPayloadJsonScript({ ssrContext: ssrContext(), data: payload })
    const raw = script!.innerHTML as string
    expect(script!['data-nuxt-payload-format']).toBe('json')
    expect(raw.startsWith('{')).toBe(true)
    expect(raw).not.toContain('</script>')
    expect(raw).not.toContain('<!--')
    expect(raw).not.toContain('-->')
    expect(raw).not.toContain('/')
    expect(raw).not.toContain('\u2028')
    expect(raw).not.toContain('\u2029')
    expect(raw).toContain('\\u003C')
    expect(raw).toContain('\\u003E')
    expect(raw).toContain('\\u002F')
    expect(raw).toContain('\\u2028')
    expect(raw).toContain('\\u2029')

    const parsed = JSON.parse(raw)
    expect(Object.keys(parsed.data)).toEqual(['a', 'b'])
    expect(Object.keys(parsed.state)).toEqual(['$sa', '$sb'])
    expect(parsed).toEqual({
      data: {
        a: {
          html: '</script><!-- -->',
          url: '/path/to/page',
          seps: 'line\u2028para\u2029end',
          nested: { ok: true },
        },
        b: [1, 0, -42.5, true, false, null, 'hello'],
      },
      state: {
        $sa: 'first',
        $sb: { count: 2 },
      },
      serverRendered: true,
      path: '/test',
    })
  })

  it('keeps `_payload.json` responses in devalue format for cross-deploy compatibility', () => {
    const event = { res: {} } as RendererEvent
    const payload = {
      data: shallowReactive({ b: 2, a: 1 }),
      state: reactive({}),
      once: new Set<string>(),
      _errors: shallowReactive({}),
      serverRendered: true,
    }
    const body = renderPayloadResponse(ssrContext('/', payload), event).body
    expect(body.startsWith('[')).toBe(true)
    expect(parse(body, defaultRevivers)).toEqual({ data: { a: 1, b: 2 }, buildId: 'test', prerenderedAt: undefined })
  })

  it.each<[string, () => unknown]>([
    ['undefined in object', () => ({ a: undefined })],
    ['undefined in array', () => [1, undefined, 2]],
    ['negative zero', () => ({ n: -0 })],
    ['NaN', () => ({ n: Number.NaN })],
    ['Infinity', () => ({ n: Number.POSITIVE_INFINITY })],
    ['-Infinity', () => ({ n: Number.NEGATIVE_INFINITY })],
    ['Date', () => ({ d: new Date('2026-01-01T00:00:00.000Z') })],
    ['URL', () => ({ u: new URL('https://nuxt.com/') })],
    ['RegExp', () => ({ r: /nuxt/gi })],
    ['Map', () => ({ m: new Map([['a', 1]]) })],
    ['Set', () => ({ s: new Set(['a']) })],
    ['BigInt', () => ({ b: 42n })],
    ['Ref', () => ({ r: ref('hello') })],
    ['ShallowRef', () => ({ r: shallowRef('hello') })],
    ['Reactive', () => ({ r: reactive({ a: 1 }) })],
    ['ShallowReactive', () => ({ r: shallowReactive({ a: 1 }) })],
    ['Readonly', () => ({ r: readonly({ a: 1 }) })],
    ['NuxtError with toJSON', () => ({
      __nuxt_error: true,
      status: 404,
      toJSON: () => ({ __nuxt_error: true, status: 404 }),
    })],
    ['Island payload', () => ({ __nuxt_island: { key: 'Island_abc', params: {} } })],
    ['non-enumerable Island marker', () => Object.defineProperty({ a: 1 }, '__nuxt_island', { value: { key: 'Island_abc', params: {} } })],
    ['shared object reference', () => {
      const shared = { x: 1 }
      return { a: shared, b: shared }
    }],
    ['cyclic object', () => {
      const obj: Record<string, unknown> = { a: 1 }
      obj.self = obj
      return obj
    }],
    ['non-enumerable toJSON', () => Object.defineProperty({ a: 1 }, 'toJSON', { value: () => ({ a: 2 }) })],
    ['sparse array', () => {
      // eslint-disable-next-line no-sparse-arrays
      return [1, , 3]
    }],
    ['array with extra property', () => {
      const arr = [1, 2] as unknown[] & { extra?: string }
      arr.extra = 'yes'
      return arr
    }],
    ['null-prototype object', () => Object.assign(Object.create(null), { a: 1 })],
  ])('falls back to devalue for %s', (_label, makeValue) => {
    const payload = {
      data: shallowReactive({ val: makeValue() }),
      serverRendered: true,
    }
    const [script] = renderPayloadJsonScript({ ssrContext: ssrContext(), data: payload })
    const raw = script!.innerHTML as string
    expect(script!['data-nuxt-payload-format']).toBeUndefined()
    expect(raw.startsWith('[')).toBe(true)
    const revived = parse(raw, defaultRevivers) as { data: { val: unknown } }
    expect(revived.data).toBeDefined()
  })

  it('invokes getters only once and never invokes Proxy traps, Set subclass getters, or Vue flag getters', () => {
    let getterCalls = 0
    const payload = {
      data: shallowReactive({
        box: {
          get count () {
            return ++getterCalls
          },
        },
      }),
      serverRendered: true,
    }
    const [script] = renderPayloadJsonScript({ ssrContext: ssrContext(), data: payload })
    expect(script!['data-nuxt-payload-format']).toBeUndefined()
    expect(getterCalls).toBe(1)
    expect((parse(script!.innerHTML as string, defaultRevivers) as { data: { box: { count: number } } }).data.box.count).toBe(1)

    // Proxy returning a Date on the second read must fall back to devalue
    let proxyReads = 0
    const trickyProxy = new Proxy({ when: 'plain' }, {
      get (target, prop, receiver) {
        if (prop === 'when') {
          return ++proxyReads === 1 ? 'plain' : new Date('2026-01-01T00:00:00.000Z')
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const [proxyScript] = renderPayloadJsonScript({ ssrContext: ssrContext(), data: { data: shallowReactive({ trickyProxy }), serverRendered: true } })
    expect(proxyScript!['data-nuxt-payload-format']).toBeUndefined()
    expect(proxyScript!.innerHTML).toMatch(/^\[/)

    // Non-enumerable container on root must fall back to devalue rather than being dropped
    const nonEnumRoot = { serverRendered: true }
    Object.defineProperty(nonEnumRoot, 'data', { value: { answer: 42 }, enumerable: false, configurable: true })
    const [nonEnumScript] = renderPayloadJsonScript({ ssrContext: ssrContext(), data: nonEnumRoot })
    expect(nonEnumScript!['data-nuxt-payload-format']).toBeUndefined()
    expect((parse(nonEnumScript!.innerHTML as string, defaultRevivers) as { data: { answer: number } }).data.answer).toBe(42)

    // Set subclass size getter and plain-object __v_isReactive getter must not be invoked by the eligibility walk
    let sizeCalls = 0
    class CustomSet extends Set<string> {
      override get size () {
        sizeCalls++
        return super.size
      }
    }
    const customOnce = new CustomSet(['a'])
    const [setScript] = renderPayloadJsonScript({ ssrContext: ssrContext(), data: { once: customOnce, serverRendered: true } })
    expect(setScript!['data-nuxt-payload-format']).toBeUndefined()
    expect(sizeCalls).toBe(1)

    let flagCalls = 0
    const flagObj = {}
    Object.defineProperty(flagObj, '__v_isReactive', {
      get () {
        flagCalls++
        return false
      },
      enumerable: false,
    })
    const [flagScript] = renderPayloadJsonScript({ ssrContext: ssrContext(), data: { data: shallowReactive({ flagObj }), serverRendered: true } })
    expect(flagScript!['data-nuxt-payload-format']).toBeUndefined()
    // only devalue's ShallowReactive and Reactive reducers read __v_isReactive (0 extra reads from eligibility check)
    expect(flagCalls).toBe(2)
  })

  it('preserves shared reference identity via devalue fallback', () => {
    const shared = { x: 1 }
    const payload = { data: shallowReactive({ a: shared, b: shared }), serverRendered: true }
    const raw = renderPayloadJsonScript({ ssrContext: ssrContext(), data: payload })[0]!.innerHTML as string
    expect(raw.startsWith('[')).toBe(true)
    const revived = parse(raw, defaultRevivers) as { data: { a: object, b: object } }
    expect(revived.data.a).toBe(revived.data.b)
  })

  it('preserves -0 and null prototype via devalue fallback', () => {
    const nullProto = Object.assign(Object.create(null), { a: 1 })
    const payload = { data: shallowReactive({ negZero: -0, nullProto }), serverRendered: true }
    const raw = renderPayloadJsonScript({ ssrContext: ssrContext(), data: payload })[0]!.innerHTML as string
    expect(raw.startsWith('[')).toBe(true)
    const revived = parse(raw, defaultRevivers) as { data: { negZero: number, nullProto: Record<string, unknown> } }
    expect(Object.is(revived.data.negZero, -0)).toBe(true)
    expect(Object.getPrototypeOf(revived.data.nullProto)).toBeNull()
  })

  it('falls back to devalue for toJSON, Symbol keys, and nested or root __proto__ keys', () => {
    const toJsonPayload = { data: shallowReactive({ val: { a: 1, toJSON: () => ({ a: 2 }) } }) }
    expect(() => renderPayloadJsonScript({ ssrContext: ssrContext(), data: toJsonPayload })).toThrow()

    const symPayload = { data: shallowReactive({ val: { [Symbol('s')]: 1 } }) }
    expect(() => renderPayloadJsonScript({ ssrContext: ssrContext(), data: symPayload })).toThrow()

    const protoObj = JSON.parse('{"__proto__":1}')
    const protoPayload = { data: shallowReactive({ val: protoObj }) }
    expect(() => renderPayloadJsonScript({ ssrContext: ssrContext(), data: protoPayload })).toThrow()

    const rootProtoPayload = Object.defineProperty({ serverRendered: true }, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true })
    expect(() => renderPayloadJsonScript({ ssrContext: ssrContext(), data: rootProtoPayload })).toThrow()
  })

  it('falls back to devalue for custom reducers, overridden built-in names, and non-enumerable reducers', () => {
    const payload = { data: shallowReactive({ text: '<original-blink>' }), serverRendered: true }

    const customCtx = ssrContext('/', payload, {
      BlinkingText: data => data === '<original-blink>' && '_',
    })
    const customRaw = renderPayloadJsonScript({ ssrContext: customCtx, data: payload })[0]!.innerHTML as string
    expect(customRaw.startsWith('[')).toBe(true)
    expect(customRaw).toContain('BlinkingText')

    const overrideRefCtx = ssrContext('/', payload, {
      Ref: data => data === '<original-blink>' && 'overridden',
    })
    const overrideRaw = renderPayloadJsonScript({ ssrContext: overrideRefCtx, data: payload })[0]!.innerHTML as string
    expect(overrideRaw.startsWith('[')).toBe(true)
    expect(overrideRaw).toContain('overridden')

    const nonEnumCtx = ssrContext('/', payload)
    Object.defineProperty(nonEnumCtx['~payloadReducers'], 'Hidden', {
      value: () => false,
      enumerable: false,
    })
    const nonEnumRaw = renderPayloadJsonScript({ ssrContext: nonEnumCtx, data: payload })[0]!.innerHTML as string
    expect(nonEnumRaw.startsWith('[')).toBe(true)

    const reorderedCtx = {
      'url': '/',
      'config': {},
      'runtimeConfig': { app: { buildId: 'test' } },
      '~payloadReducers': {
        Reactive: markBuiltin((data: unknown) => isReactive(data) && toRaw(data)),
        ShallowReactive: markBuiltin((data: unknown) => isReactive(data) && isShallow(data) && toRaw(data)),
      },
    } as unknown as NuxtSSRContext
    const reorderedRaw = renderPayloadJsonScript({ ssrContext: reorderedCtx, data: payload })[0]!.innerHTML as string
    expect(reorderedRaw.startsWith('[')).toBe(true)
  })

  it('falls back to devalue when container reactivity differs from client defaults', () => {
    const deepDataPayload = { data: reactive({ a: 1 }), serverRendered: true }
    const rawData = renderPayloadJsonScript({ ssrContext: ssrContext(), data: deepDataPayload })[0]!.innerHTML as string
    expect(rawData.startsWith('[')).toBe(true)

    const shallowStatePayload = { state: shallowReactive({ $sa: 1 }), serverRendered: true }
    const rawState = renderPayloadJsonScript({ ssrContext: ssrContext(), data: shallowStatePayload })[0]!.innerHTML as string
    expect(rawState.startsWith('[')).toBe(true)

    const plainDataPayload = { data: { a: 1 }, serverRendered: true }
    const rawPlain = renderPayloadJsonScript({ ssrContext: ssrContext(), data: plainDataPayload })[0]!.innerHTML as string
    expect(rawPlain.startsWith('[')).toBe(true)
  })
})

describe('getPayloadKeySizes', () => {
  it('returns keys sorted by serialized size', () => {
    const sizes = getPayloadKeySizes({
      small: 'a',
      large: 'x'.repeat(100),
      medium: 'y'.repeat(10),
    }, {})

    expect(sizes.map(([key]) => key)).toEqual(['large', 'medium', 'small'])
  })

  it('skips values that cannot be stringified', () => {
    const sizes = getPayloadKeySizes({
      fn: () => {},
      ok: 'value',
    }, {})

    expect(sizes.map(([key]) => key)).toEqual(['ok'])
  })
})

describe('renderPayloadJsonScript (dev)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('warns once about large payloads with the largest keys', () => {
    vi.stubGlobal('__TEST_DEV__', true)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const data = { data: { big: 'z'.repeat(200 * 1024), small: 'tiny' } }
    renderPayloadJsonScript({ ssrContext: ssrContext('/large'), data })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('NUXT_E8006'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('`big`'))

    warn.mockClear()
    renderPayloadJsonScript({ ssrContext: ssrContext('/large'), data })
    expect(warn).not.toHaveBeenCalled()
  })

  it('bounds the set of urls it has warned about', () => {
    vi.stubGlobal('__TEST_DEV__', true)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const data = { data: { big: 'z'.repeat(101 * 1024) } }
    for (let i = 0; i <= 100; i++) {
      renderPayloadJsonScript({ ssrContext: ssrContext(`/bounded/${i}`), data })
    }
    expect(warn).toHaveBeenCalledTimes(101)

    warn.mockClear()
    for (let i = 1; i <= 100; i++) {
      renderPayloadJsonScript({ ssrContext: ssrContext(`/bounded/${i}`), data })
    }
    expect(warn).not.toHaveBeenCalled()

    warn.mockClear()
    renderPayloadJsonScript({ ssrContext: ssrContext('/bounded/0'), data })
    expect(warn).toHaveBeenCalledOnce()
  })

  it('does not warn for small payloads', () => {
    vi.stubGlobal('__TEST_DEV__', true)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    renderPayloadJsonScript({ ssrContext: ssrContext('/small'), data: { data: { key: 'value' } } })
    expect(warn).not.toHaveBeenCalled()
  })
})
