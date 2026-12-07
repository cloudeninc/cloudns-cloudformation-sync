import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { clearZoneCache, CloudnsRecord, DesiredRecord, planRecord, recordKey, syncRecords } from '../src/cloudns-cloudformation-sync'

const NOTE = (exportName: string) => `managed-by=cloudns-cloudformation-sync stack=app-dev export=${exportName}`

function desired(type: string, hostName: string, value: string, zoneName = 'example.fi'): DesiredRecord {
  const exportName = `ClouDNS:${type}:${[hostName, ...zoneName.split('.')].filter(Boolean).join(':')}`
  return { zoneName, hostName, type, value, stackName: 'app-dev', exportName }
}

function record(id: string, host: string, type: string, value: string, note?: string): CloudnsRecord {
  return { id, host, type, ttl: '300', record: value, ...(note !== undefined ? { note } : {}) }
}

const API = 'd-abc.execute-api.eu-west-1.amazonaws.com'
const OLD_ALIAS = record('1', 'api', 'ALIAS', API, NOTE('ClouDNS:ALIAS:api:example:fi'))

describe('planRecord', () => {
  const none = new Set<string>()

  test('replaces an ALIAS the tool wrote when the export becomes a CNAME', () => {
    expect(planRecord([OLD_ALIAS], desired('CNAME', 'api', API), '300', none)).toEqual({ kind: 'replace', replaced: [OLD_ALIAS] })
  })

  test('replaces A and AAAA records the tool wrote', () => {
    const a = record('2', 'api', 'A', '192.0.2.1', NOTE('ClouDNS:A:api:example:fi'))
    const aaaa = record('3', 'api', 'AAAA', '2001:db8::1', NOTE('ClouDNS:AAAA:api:example:fi'))
    expect(planRecord([a, aaaa], desired('CNAME', 'api', API), '300', none)).toEqual({ kind: 'replace', replaced: [a, aaaa] })
  })

  test('replaces a CNAME the tool wrote when the export becomes an ALIAS', () => {
    const cname = record('4', 'api', 'CNAME', API, NOTE('ClouDNS:CNAME:api:example:fi'))
    expect(planRecord([cname], desired('ALIAS', 'api', API), '300', none)).toEqual({ kind: 'replace', replaced: [cname] })
  })

  test('refuses, and touches nothing, when the colliding record was added by hand', () => {
    const byHand = record('5', 'api', 'ALIAS', API)
    const action = planRecord([byHand], desired('CNAME', 'api', API), '300', none)
    expect(action.kind).toBe('refuse')
    expect(action.kind === 'refuse' && action.reason).toContain('added by hand')
  })

  test('refuses when one colliding record is ours and another was added by hand', () => {
    const byHand = record('6', 'api', 'A', '192.0.2.1')
    expect(planRecord([OLD_ALIAS, byHand], desired('CNAME', 'api', API), '300', none).kind).toBe('refuse')
  })

  test('refuses when another export still claims the colliding record', () => {
    const wanted = new Set([recordKey('example.fi', 'api', 'ALIAS')])
    const action = planRecord([OLD_ALIAS], desired('CNAME', 'api', API), '300', wanted)
    expect(action.kind === 'refuse' && action.reason).toContain('another export still claims')
  })

  test('refuses to replace a record another stack wrote, which that stack may still export', () => {
    const otherStack = record('10', 'api', 'ALIAS', API, 'managed-by=cloudns-cloudformation-sync stack=other-dev export=ClouDNS:ALIAS:api:example:fi')
    const action = planRecord([otherStack], desired('CNAME', 'api', API), '300', none)
    expect(action.kind).toBe('refuse')
    expect(action.kind === 'refuse' && action.reason).toContain('from stack other-dev')
  })

  test('refuses a CNAME at the zone apex', () => {
    const action = planRecord([], desired('CNAME', '', 'd123.cloudfront.net'), '300', none)
    expect(action.kind === 'refuse' && action.reason).toContain('apex')
  })

  test('leaves records of other hosts and non-colliding types alone', () => {
    const otherHost = record('7', 'www', 'ALIAS', API, NOTE('ClouDNS:ALIAS:www:example:fi'))
    const txt = record('8', 'api', 'TXT', 'v=spf1 -all', NOTE('ClouDNS:TXT:api:example:fi'))
    expect(planRecord([otherHost, txt], desired('MX', 'api', 'mail.example.fi'), '300', none)).toEqual({ kind: 'create' })
    expect(planRecord([otherHost], desired('CNAME', 'api', API), '300', none)).toEqual({ kind: 'create' })
  })

  test('keeps OK, ADOPT and UPDATE for a record of the same type', () => {
    const exportName = 'ClouDNS:CNAME:api:example:fi'
    const same = record('9', 'api', 'CNAME', API, NOTE(exportName))
    expect(planRecord([same], desired('CNAME', 'api', API), '300', none).kind).toBe('ok')
    expect(planRecord([{ ...same, note: undefined }], desired('CNAME', 'api', API), '300', none).kind).toBe('adopt')
    expect(planRecord([same], desired('CNAME', 'api', 'd-new.execute-api.eu-west-1.amazonaws.com'), '300', none).kind).toBe('update')
  })
})

/**
 * A ClouDNS zone in memory, answering the calls the tool makes the way ClouDNS does: add-record
 * refuses a record that collides with another at the same host, and mod-record answers Success
 * without changing the type (both seen against the real API on 7 Dec 2026).
 */
class FakeCloudns {
  records = new Map<string, CloudnsRecord>()
  calls: string[] = []
  nextId = 100
  failAddType?: string

  constructor(initial: CloudnsRecord[]) {
    for (const r of initial) this.records.set(r.id, { ...r })
  }

  handle(url: string): unknown {
    const { pathname, searchParams: q } = new URL(url)
    const op = pathname.replace('/dns/', '').replace('.json', '')
    this.calls.push(op)
    switch (op) {
      case 'records':
        return Object.fromEntries([...this.records.values()].map((r) => [r.id, r]))
      case 'delete-record':
        this.records.delete(q.get('record-id')!)
        return { status: 'Success' }
      case 'set-record-note':
        this.records.get(q.get('record-id')!)!.note = q.get('note')!
        return { status: 'Success' }
      case 'mod-record': {
        const r = this.records.get(q.get('record-id')!)!
        Object.assign(r, { record: q.get('record')!, ttl: q.get('ttl')! })
        return { status: 'Success' }
      }
      case 'add-record': {
        const host = q.get('host')!
        const type = q.get('record-type')!
        if (type === this.failAddType) return { status: 'Failed', statusDescription: 'Simulated failure' }
        const collision = [...this.records.values()].find((r) => r.host === host && r.type !== type && (r.type === 'CNAME' || type === 'CNAME'))
        if (collision) return { status: 'Failed', statusDescription: `The ${collision.type} record is colliding with the new one you are trying to add.` }
        const id = String(this.nextId++)
        this.records.set(id, { id, host, type, record: q.get('record')!, ttl: q.get('ttl')! })
        return { status: 'Success', data: { id: Number(id) } }
      }
    }
    throw new Error(`Unexpected call ${op}`)
  }

  at(host: string) {
    return [...this.records.values()].filter((r) => r.host === host).map((r) => ({ type: r.type, record: r.record, note: r.note }))
  }
}

describe('syncRecords against a fake ClouDNS', () => {
  let fake: FakeCloudns
  let fetchSpy: ReturnType<typeof spyOn>
  let logs: string[]
  let logSpy: ReturnType<typeof spyOn>
  let errorSpy: ReturnType<typeof spyOn>

  function setup(initial: CloudnsRecord[]) {
    fake = new FakeCloudns(initial)
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => new Response(JSON.stringify(fake.handle(url)))) as typeof fetch)
  }

  beforeEach(() => {
    clearZoneCache()
    logs = []
    logSpy = spyOn(console, 'log').mockImplementation((...args: unknown[]) => void logs.push(args.join(' ')))
    errorSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void logs.push(args.join(' ')))
  })

  afterEach(() => {
    fetchSpy?.mockRestore()
    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  test('switches a managed ALIAS to the CNAME, with the new note', async () => {
    setup([OLD_ALIAS])
    const want = desired('CNAME', 'api', API)
    await syncRecords('user', 'pw', [want], '300', false)
    expect(fake.at('api')).toEqual([{ type: 'CNAME', record: API, note: NOTE(want.exportName) }])
    expect(fake.calls.filter((c) => c !== 'records')).toEqual(['delete-record', 'add-record', 'set-record-note'])
    expect(logs.some((l) => l.startsWith('REPLACE api.example.fi ALIAS'))).toBe(true)
  })

  test('the same change without the fix collides, as it does at ClouDNS', () => {
    const fresh = new FakeCloudns([OLD_ALIAS])
    const url = 'https://api.cloudns.net/dns/add-record.json?host=api&record-type=CNAME&record=x&ttl=300'
    expect((fresh.handle(url) as { status: string }).status).toBe('Failed')
  })

  test('a dry run shows REPLACE and writes nothing', async () => {
    setup([OLD_ALIAS])
    await syncRecords('user', 'pw', [desired('CNAME', 'api', API)], '300', true)
    expect(logs.some((l) => l.startsWith('REPLACE api.example.fi ALIAS'))).toBe(true)
    expect(fake.calls.every((c) => c === 'records')).toBe(true)
    expect(fake.at('api')).toEqual([{ type: 'ALIAS', record: API, note: OLD_ALIAS.note }])
  })

  test('puts the old ALIAS back, note and all, when adding the CNAME fails', async () => {
    setup([OLD_ALIAS])
    fake.failAddType = 'CNAME'
    await expect(syncRecords('user', 'pw', [desired('CNAME', 'api', API)], '300', false)).rejects.toThrow(/Replace failed.*Put back ALIAS/)
    expect(fake.at('api')).toEqual([{ type: 'ALIAS', record: API, note: OLD_ALIAS.note }])
  })

  test('a record added by hand is reported, not deleted, and the other exports still sync', async () => {
    const byHand = record('5', 'dev', 'ALIAS', 'd111111abcdef8.cloudfront.net')
    setup([byHand, OLD_ALIAS])
    await expect(
      syncRecords('user', 'pw', [desired('CNAME', 'dev', 'd111111abcdef8.cloudfront.net'), desired('CNAME', 'api', API)], '300', false, true)
    ).rejects.toThrow(/1 export refused, so nothing was pruned: dev\.example\.fi .*added by hand/)
    expect(fake.at('dev')).toEqual([{ type: 'ALIAS', record: 'd111111abcdef8.cloudfront.net', note: undefined }])
    expect(fake.at('api').map((r) => r.type)).toEqual(['CNAME'])
  })

  test('a CNAME at the apex is refused without any write', async () => {
    setup([])
    await expect(syncRecords('user', 'pw', [desired('CNAME', '', 'd123.cloudfront.net')], '300', false)).rejects.toThrow(/apex/)
    expect(fake.calls.every((c) => c === 'records')).toBe(true)
  })
})
