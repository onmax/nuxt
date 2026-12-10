/// <reference path="../fixtures/basic/.nuxt/nuxt.d.ts" />

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, isReactive, isShallow, reactive, ref, shallowReactive, toRaw } from 'vue'
import { stringify } from 'devalue'
import { parsePayload } from '#app/composables/payload'

async function reviveFromScript (textContent: string, format?: 'json') {
  const existingEl = document.getElementById('__NUXT_DATA__')
  const existingNuxt = window.__NUXT__
  const el = document.createElement('script')
  el.id = '__NUXT_DATA__'
  el.type = 'application/json'
  if (format) {
    el.dataset.nuxtPayloadFormat = format
  }
  el.textContent = textContent
  if (existingEl) {
    existingEl.remove()
  }
  window.__NUXT__ = { config: { public: {}, app: { baseURL: '/', buildId: 'test', buildAssetsDir: '/_nuxt/', cdnURL: '' } } }
  document.body.appendChild(el)

  try {
    vi.resetModules()
    const { createNuxtApp: createFreshNuxtApp } = await import('#app/nuxt')
    const { default: revivePayloadPlugin } = await import('#app/plugins/revive-payload.client')
    const app = createFreshNuxtApp({ vueApp: createApp({}) })

    await app.runWithContext(() => revivePayloadPlugin.setup!(app))
    return { app }
  } finally {
    el.remove()
    if (existingEl) {
      document.body.appendChild(existingEl)
    }
    window.__NUXT__ = existingNuxt
  }
}

describe('plain-JSON client payload revival', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps parsePayload devalue-only so non-devalue JSON error bodies are rejected', async () => {
    await expect(parsePayload('{"error":"rate limited"}')).rejects.toThrow()

    const rich = stringify({ data: { when: new Date('2026-01-01T00:00:00.000Z') }, serverRendered: true })
    const parsedRich = await parsePayload(rich)
    expect(parsedRich.data.when).toBeInstanceOf(Date)
    expect(parsedRich.data.when.toISOString()).toBe('2026-01-01T00:00:00.000Z')
  })

  it('rejects plain-JSON inline payloads containing __proto__ keys', async () => {
    await expect(reviveFromScript('{"__proto__":{"polluted":true}}', 'json')).rejects.toThrow(/__proto__/)
    await expect(reviveFromScript('{"data":{"nested":{"__proto__":{"polluted":true}}}}', 'json')).rejects.toThrow(/__proto__/)
  })

  it('revives marked plain-JSON inline payloads (including BOM and whitespace) with matching reactivity', async () => {
    const { app } = await reviveFromScript(`\uFEFF \n${JSON.stringify({
      data: { post: { title: 'Hello' } },
      state: { $scount: { value: 3 } },
      _errors: { failed: { status: 500 } },
      serverRendered: true,
      path: '/hello',
    })}`, 'json')

    expect(isReactive(app.payload.data) && isShallow(app.payload.data)).toBe(true)
    expect(isReactive(app.payload.state) && !isShallow(app.payload.state)).toBe(true)
    expect(isReactive(app.payload._errors) && isShallow(app.payload._errors)).toBe(true)
    expect(app.payload.data.post).toEqual({ title: 'Hello' })
    expect(isReactive(app.payload.data.post)).toBe(false)
    expect(isReactive(app.payload.state.$scount)).toBe(true)
    expect(app.payload.state.$scount).toEqual({ value: 3 })
    expect(app.payload._errors.failed).toEqual({ status: 500 })
    expect(app.payload.path).toBe('/hello')
    expect(app.payload.serverRendered).toBe(true)
  })

  it('preserves devalue-revived reactive containers and rich types during client revival', async () => {
    const rich = stringify({
      data: shallowReactive({ when: new Date('2026-01-01T00:00:00.000Z'), count: ref(7) }),
      state: reactive({ $sflag: true }),
      once: new Set(['init']),
      serverRendered: true,
    }, {
      ShallowReactive: v => isReactive(v) && isShallow(v) && toRaw(v),
      Reactive: v => isReactive(v) && toRaw(v),
      Ref: v => v && typeof v === 'object' && '__v_isRef' in v && v.value,
    })

    const { app } = await reviveFromScript(rich)

    expect(isReactive(app.payload.data) && isShallow(app.payload.data)).toBe(true)
    expect(isReactive(app.payload.state) && !isShallow(app.payload.state)).toBe(true)
    expect(app.payload.data.when).toBeInstanceOf(Date)
    expect(app.payload.data.count.value).toBe(7)
    expect(app.payload.state.$sflag).toBe(true)
    expect(app.payload.once).toEqual(new Set(['init']))
  })
})
