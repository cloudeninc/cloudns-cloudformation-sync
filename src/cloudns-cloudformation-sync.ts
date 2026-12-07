/**
 * Read AWS CloudFormation Exports and autogenerate ClouDNS records based on their names and values.
 * Kenneth Falck <kennu@clouden.net> (C) Clouden Oy 2020-2026
 *
 * This tool can be used to autogenerate ClouDNS records for CloudFormation resources like
 * CloudFront distributions and API Gateway domains.
 *
 * CloudFormation export name must specify the resource type and record hostname as follows:
 * ClouDNS:CNAME:myhost:example:org
 *
 * CloudFormation export value must specify the record value as-is (for instance, a distribution domain name):
 * xxxxxxxxxxxxxx.cloudfront.net
 *
 * The above example will generate the following record in the ClouDNS zone example.org:
 * myhost.example.org CNAME xxxxxxxxxxxxxx.cloudfront.net
 *
 * Other resource types are also allowed (A, AAAA, ALIAS, etc).
 *
 * ## Ownership and pruning
 *
 * Every record this tool writes is stamped with a ClouDNS record note naming the tool, the stack
 * whose export produced it, and that export. The note is what makes deletion safe: a zone holds
 * plenty of records nobody here created, and without a marker there is no way to tell an orphan
 * left behind by a deleted export from something a human added by hand. Records without the marker
 * are never candidates for deletion.
 *
 * Stamping happens on every sync, so records created before this feature are adopted the next time
 * they are seen. That is safe because a record is only ever stamped when an export currently claims
 * it — the tool is already overwriting that record's value, so it already owns it.
 *
 * Pruning is opt-in and never happens by accident:
 *
 *   --prune        delete managed records whose export is gone, but only when this run actually
 *                  found exports. An empty export set is far more likely a wrong --stack or an AWS
 *                  error than a genuine instruction to delete every record.
 *   --force-prune  also prune when the export set is empty, for the real teardown case. Requires an
 *                  explicit --zone, because with no exports there is nothing to infer a zone from.
 *
 * A cap on how many records one run may delete applies to both.
 */
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm'
import { CloudFormationClient, ListExportsCommand, ListExportsOutput } from '@aws-sdk/client-cloudformation'
import * as querystring from 'querystring'

// Load ~/.aws/config
process.env.AWS_SDK_LOAD_CONFIG = '1'

/** Marks a record as ours. Present in the note of every record this tool manages. */
const NOTE_MARKER = 'managed-by=cloudns-cloudformation-sync'

/** Most records one run will delete before refusing. Raise with --max-prune when it is genuinely more. */
const DEFAULT_MAX_PRUNE = 10

type CloudnsRestCallResponse = any

interface Options {
  username: string
  passwordParameter: string
  ttl: string
  stackNames: string[]
  zoneNames: string[]
  prune: boolean
  forcePrune: boolean
  maxPrune: number
  dryRun: boolean
}

export interface DesiredRecord {
  zoneName: string
  hostName: string
  type: string
  value: string
  /** MX only: the preference, from the export value's first word */
  priority?: string
  stackName: string
  exportName: string
}

export interface CloudnsRecord {
  id: string
  host: string
  type: string
  ttl: string
  record: string
  priority?: string | number
  note?: string
}

const USAGE = `ClouDNS CloudFormation Sync

Usage: cloudns-cloudformation-sync -u <username> -p <password-parameter> [options]
       cloudns-cloudformation-sync <username> <password-parameter> [ttl [stack...]]   (legacy)

  -u, --username <name>         ClouDNS API sub-auth-user
  -p, --password-parameter <p>  SSM parameter holding the encrypted ClouDNS API password
  -t, --ttl <seconds>           TTL for generated records (default 300)
  -s, --stack <name|arn>        Limit to this CloudFormation stack; repeatable
  -z, --zone <name>             Also scan this zone when pruning; repeatable
      --prune                   Delete managed records whose export is gone
      --force-prune             Also prune when no exports were found; requires --zone
      --max-prune <n>           Most records one run may delete (default ${DEFAULT_MAX_PRUNE})
  -n, --dry-run                 Report what would change without changing it
  -h, --help                    Show this help
  -V, --version                 Show the version

AWS_PROFILE selects the AWS credentials, as usual. DEBUG=1 prints full stack traces on error.`

export function parseArgs(argv: string[]): Options {
  const options: Options = {
    username: '',
    passwordParameter: '',
    ttl: '300',
    stackNames: [],
    zoneNames: [],
    prune: false,
    forcePrune: false,
    maxPrune: DEFAULT_MAX_PRUNE,
    dryRun: false,
  }

  /**
   * Anything not starting with "-" in the first position is the old positional form:
   * <username> <password-parameter> [ttl [stack...]]. Kept working so existing deploy scripts and
   * CI jobs do not have to change in the same release that adds pruning.
   */
  if (argv.length && !argv[0].startsWith('-')) {
    options.username = argv[0]
    options.passwordParameter = argv[1] || ''
    /**
     * Options are still honoured after the positional arguments. Treating a trailing "-n" as a
     * stack name instead is how a run the caller believed was a rehearsal writes for real — which
     * is exactly what happened the first time this was tested.
     */
    const rest = argv.slice(2)
    const flagIndex = rest.findIndex((arg) => arg.startsWith('-'))
    const positional = flagIndex === -1 ? rest : rest.slice(0, flagIndex)
    if (positional[0]) options.ttl = positional[0]
    options.stackNames = positional.slice(1)
    if (flagIndex !== -1) applyFlags(rest.slice(flagIndex), options)
    return options
  }

  applyFlags(argv, options)
  return options
}

function applyFlags(argv: string[], options: Options): void {
  const next = (index: number, flag: string): string => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('-')) throw new Error(`Missing value for ${flag}`)
    return value
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '-u':
      case '--username':
        options.username = next(i, arg)
        i++
        break
      case '-p':
      case '--password-parameter':
        options.passwordParameter = next(i, arg)
        i++
        break
      case '-t':
      case '--ttl':
        options.ttl = next(i, arg)
        i++
        break
      case '-s':
      case '--stack':
        options.stackNames.push(next(i, arg))
        i++
        break
      case '-z':
      case '--zone':
        options.zoneNames.push(next(i, arg))
        i++
        break
      case '--prune':
        options.prune = true
        break
      case '--force-prune':
        options.prune = true
        options.forcePrune = true
        break
      case '--max-prune': {
        const raw = next(i, arg)
        const parsed = Number(raw)
        // Number('abc') is NaN, and `orphans.length > NaN` is false — an unvalidated value here
        // would quietly remove the cap rather than tighten it.
        if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`--max-prune needs a non-negative integer, got: ${raw}`)
        options.maxPrune = parsed
        i++
        break
      }
      case '-n':
      case '--dry-run':
        options.dryRun = true
        break
      case '-h':
      case '--help':
        console.log(USAGE)
        process.exit(0)
        break
      case '-V':
      case '--version':
        console.log(require('../package.json').version)
        process.exit(0)
        break
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }
}

async function cloudnsRestCall(
  cloudnsUsername: string,
  cloudnsPassword: string,
  method: string,
  relativeUrl: string,
  queryOptions: any
): Promise<CloudnsRestCallResponse> {
  const fullUrl =
    'https://api.cloudns.net' +
    relativeUrl +
    '?' +
    querystring.stringify(
      Object.assign(
        {
          'sub-auth-user': cloudnsUsername,
          'auth-password': cloudnsPassword,
        },
        queryOptions || {}
      )
    )

  const response = await fetch(fullUrl, {
    method: method,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
  })
  if (!response.ok) {
    const errorText = await response.text()
    console.error('HTTP Error', response.status, response.statusText, errorText)
    throw new Error(errorText)
  }
  return (await response.json()) as CloudnsRestCallResponse
}

/**
 * ClouDNS reports failures in the body with HTTP 200, so a call is only successful if it says so.
 *
 * Treating "not the string Failed" as success is how a rejected write gets reported as done —
 * checked positively here instead.
 */
function assertSuccess(result: any, what: string): void {
  const status = result?.status
  if (status === 'Success' || status === 1 || status === '1') return
  throw new Error(`${what} failed: ${result?.statusDescription || result?.statusMessage || JSON.stringify(result)}`)
}

/**
 * The ClouDNS zone a record name belongs to, and its host name within that zone.
 *
 * The most specific zone the account holds wins, the way DNS delegation does: with both example.org
 * and a delegated dev.example.org, www.dev.example.org goes into dev.example.org, because a record
 * written into example.org under that name is never served once the subdomain is delegated. Checked
 * from the full name down to two labels, so a name that is itself a zone gets the apex (empty host).
 */
export async function autoDetectCloudnsHostAndZone(cloudnsUsername: string, cloudnsPassword: string, name: string, zoneCache: any) {
  const nameParts = name.split('.')
  for (let zoneLabels = nameParts.length; zoneLabels >= 2; zoneLabels--) {
    const zoneName = nameParts.slice(nameParts.length - zoneLabels).join('.')
    const zoneResponse =
      zoneCache[zoneName] ||
      (await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'GET', '/dns/get-zone-info.json', {
        'domain-name': zoneName,
      }))
    zoneCache[zoneName] = zoneResponse
    if (zoneResponse.status === '1') {
      return {
        hostName: nameParts.slice(0, nameParts.length - zoneLabels).join('.'),
        zoneName: zoneName,
      }
    }
  }
  throw new Error('Zone Not Found: ' + name)
}

/**
 * Every record in a zone, notes included. Also the basis for finding orphans.
 *
 * Cached per run: looking a record up and then verifying it used to cost two whole-zone calls each,
 * so twenty exports meant forty listings against an API that rate limits. Any write invalidates the
 * zone, and verification always reads fresh, so a cached listing is never used to judge something
 * that has just changed.
 */
const zoneRecordsCache = new Map<string, CloudnsRecord[]>()

async function listZoneRecords(cloudnsUsername: string, cloudnsPassword: string, zoneName: string, fresh = false): Promise<CloudnsRecord[]> {
  if (!fresh) {
    const cached = zoneRecordsCache.get(zoneName)
    if (cached) return cached
  }
  const response = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'GET', '/dns/records.json', {
    'domain-name': zoneName,
    'include-notes': '1',
  })
  // An empty zone comes back as an empty array rather than an empty object.
  const records = !response || Array.isArray(response) ? [] : (Object.values(response) as CloudnsRecord[])
  zoneRecordsCache.set(zoneName, records)
  return records
}

function ownershipNote(stackName: string, exportName: string): string {
  return `${NOTE_MARKER} stack=${stackName} export=${exportName}`
}

/** The stack named in a record's note, or undefined when the record is not ours. */
function noteStackName(record: CloudnsRecord): string | undefined {
  if (!record.note || record.note.indexOf(NOTE_MARKER) === -1) return undefined
  const match = /stack=(\S+)/.exec(record.note)
  return match ? match[1] : ''
}

async function setRecordNote(
  cloudnsUsername: string,
  cloudnsPassword: string,
  zoneName: string,
  recordId: string,
  note: string,
  dryRun: boolean
): Promise<void> {
  if (dryRun) return
  const result = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'POST', '/dns/set-record-note.json', {
    'domain-name': zoneName,
    'record-id': recordId,
    note: note,
  })
  assertSuccess(result, 'Set record note')
  zoneRecordsCache.delete(zoneName)
}

/** An export this run won't write, for a reason a person has to resolve. Other exports still sync. */
export class RefusedError extends Error {}

/** What one export needs done to its record. */
export type RecordAction =
  | { kind: 'ok' | 'adopt' | 'update'; existing: CloudnsRecord }
  | { kind: 'create' }
  | { kind: 'replace'; replaced: CloudnsRecord[] }
  | { kind: 'refuse'; reason: string }

/** The key an export claims a record under, in prune's and replace's sense. */
export function recordKey(zoneName: string, hostName: string, type: string): string {
  return `${zoneName}|${hostName}|${type}`
}

/**
 * Whether two record types can't share a host. A CNAME can have nothing beside it, so it collides
 * with every other type, and every other type collides with a CNAME. ClouDNS refuses to add a record
 * that collides ("The ALIAS record for ... is colliding with the new one you are trying to add").
 */
function typesCollide(a: string, b: string): boolean {
  return a !== b && (a === 'CNAME' || b === 'CNAME')
}

/**
 * Decides what an export needs, from the zone's records as they are now. Pure, so it can be tested
 * without ClouDNS.
 *
 * `wanted` holds the record keys every export in this run claims. A record of another type at the
 * same host is replaced only when this tool wrote it (its note) for the same stack, and no export in
 * the run still claims it: that is an export that changed type, such as ALIAS to CNAME. A record added by hand, or one another
 * export still wants, is never touched; the export is refused instead, so a person can sort it out.
 */
export function planRecord(records: CloudnsRecord[], desired: DesiredRecord, ttlValue: string, wanted: Set<string>): RecordAction {
  const { zoneName, hostName, type, value } = desired
  const name = hostName ? `${hostName}.${zoneName}` : zoneName

  if (type === 'CNAME' && !hostName) {
    return { kind: 'refuse', reason: `${name} is the zone apex, where a CNAME can't go (the apex has SOA and NS records); export an ALIAS there` }
  }

  /**
   * Match on host and type across the whole zone rather than trusting a filtered query's first
   * entry. Taking whichever record happened to come back first meant that a host with more than one
   * record of a type had one of them updated at random while the other kept serving traffic.
   */
  const matching = records.filter((record) => record.host === hostName && record.type === type)
  if (matching.length > 1) {
    console.warn('WARN', name, type, 'has', matching.length, 'records; updating the first and leaving the rest')
  }
  const existing = matching[0]
  if (existing) {
    if (existing.record === value && String(existing.ttl) === String(ttlValue) && samePriority(existing, desired)) {
      // Adopts records created before ownership notes existed, and repairs a note that drifted.
      return { kind: existing.note === ownershipNote(desired.stackName, desired.exportName) ? 'ok' : 'adopt', existing }
    }
    return { kind: 'update', existing }
  }

  const colliding = records.filter((record) => record.host === hostName && typesCollide(record.type, type))
  if (!colliding.length) return { kind: 'create' }

  const byHand = colliding.filter((record) => noteStackName(record) === undefined)
  if (byHand.length) {
    return {
      kind: 'refuse',
      reason: `${name} has ${describe(byHand)} without this tool's note, so it was added by hand; remove it by hand to let the ${type} in`,
    }
  }
  /**
   * Only the export's own stack can give a record up. A run with --stack sees no other stack's
   * exports, so a record another stack wrote may still be claimed there even though nothing in this
   * run claims it: the note proves the tool wrote it, not that its export is gone.
   */
  const otherStack = colliding.filter((record) => noteStackName(record) !== desired.stackName)
  if (otherStack.length) {
    const stacks = [...new Set(otherStack.map((record) => noteStackName(record) || '(unknown)'))].join(', ')
    return {
      kind: 'refuse',
      reason: `${name} ${type} collides with ${describe(otherStack)} from stack ${stacks}; remove that export there, and its record (with --prune), first`,
    }
  }
  const stillWanted = colliding.filter((record) => wanted.has(recordKey(zoneName, record.host, record.type)))
  if (stillWanted.length) {
    return { kind: 'refuse', reason: `${name} ${type} collides with ${describe(stillWanted)}, which another export still claims` }
  }
  return { kind: 'replace', replaced: colliding }
}

function describe(records: CloudnsRecord[]): string {
  return records.map((record) => `${record.type} ${record.record}`).join(', ')
}

/** Writes what planRecord decided. Throws when the export is refused or a write fails. */
async function createOrUpdateCloudnsResource(
  cloudnsUsername: string,
  cloudnsPassword: string,
  desired: DesiredRecord,
  ttlValue: string,
  wanted: Set<string>,
  dryRun: boolean
): Promise<void> {
  const { zoneName, hostName, type, value } = desired
  const name = hostName ? `${hostName}.${zoneName}` : zoneName
  const note = ownershipNote(desired.stackName, desired.exportName)
  const records = await listZoneRecords(cloudnsUsername, cloudnsPassword, zoneName)
  const action = planRecord(records, desired, ttlValue, wanted)

  switch (action.kind) {
    case 'refuse':
      console.log('REFUSE', name, type, value, 'ZONE', zoneName, 'HOST', hostName)
      throw new RefusedError(action.reason)

    case 'ok':
      console.log('OK', name, type, ttlValue, value, 'ZONE', zoneName, 'HOST', hostName)
      return

    case 'adopt':
      console.log('ADOPT', name, type, ttlValue, value, 'ZONE', zoneName, 'HOST', hostName)
      await setRecordNote(cloudnsUsername, cloudnsPassword, zoneName, action.existing.id, note, dryRun)
      return

    case 'update': {
      console.log('UPDATE', name, type, ttlValue, value, 'ZONE', zoneName, 'HOST', hostName)
      if (dryRun) return
      // mod-record changes the value, TTL and priority only: given another record-type, it answers
      // Success and keeps the old type. A type change is a replace.
      const result = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'POST', '/dns/mod-record.json', {
        'domain-name': zoneName,
        'record-id': action.existing.id,
        host: hostName,
        'record-type': type,
        record: value,
        ttl: ttlValue,
        ...(desired.priority !== undefined ? { priority: desired.priority } : {}),
      })
      assertSuccess(result, 'Modify record')
      await setRecordNote(cloudnsUsername, cloudnsPassword, zoneName, action.existing.id, note, dryRun)
      await verifyRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue)
      return
    }

    case 'create':
      console.log('CREATE', name, type, ttlValue, value, 'ZONE', zoneName, 'HOST', hostName)
      if (dryRun) return
      await addRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue, note)
      await verifyRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue)
      return

    case 'replace':
      console.log('REPLACE', name, describe(action.replaced), '->', type, ttlValue, value, 'ZONE', zoneName, 'HOST', hostName)
      if (dryRun) return
      await replaceRecords(cloudnsUsername, cloudnsPassword, desired, ttlValue, note, action.replaced)
      return
  }
}

/**
 * Writes every export's record. A refused export (a CNAME at an apex, or one blocked by a record
 * added by hand) doesn't stop the others, which still sync; the run fails at the end, before
 * pruning, so the deploy shows it. Any other error stops the run at once, as before.
 */
export async function syncRecords(
  cloudnsUsername: string,
  cloudnsPassword: string,
  desired: DesiredRecord[],
  ttlValue: string,
  dryRun: boolean,
  prune = false
): Promise<void> {
  const wanted = new Set(desired.map((record) => recordKey(record.zoneName, record.hostName, record.type)))
  const refused: string[] = []
  for (const record of desired) {
    try {
      await createOrUpdateCloudnsResource(cloudnsUsername, cloudnsPassword, record, ttlValue, wanted, dryRun)
    } catch (err) {
      if (!(err instanceof RefusedError)) throw err
      console.error('ERROR', err.message)
      refused.push(err.message)
    }
  }
  if (refused.length) {
    throw new Error(`${refused.length} export${refused.length === 1 ? '' : 's'} refused${prune ? ', so nothing was pruned' : ''}: ${refused.join('; ')}`)
  }
}

/** Forgets the cached zone listings, between tests. */
export function clearZoneCache(): void {
  zoneRecordsCache.clear()
}

async function addRecord(cloudnsUsername: string, cloudnsPassword: string, desired: DesiredRecord, ttlValue: string, note: string): Promise<void> {
  const result = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'POST', '/dns/add-record.json', {
    'domain-name': desired.zoneName,
    host: desired.hostName,
    'record-type': desired.type,
    record: desired.value,
    ttl: ttlValue,
    ...(desired.priority !== undefined ? { priority: desired.priority } : {}),
  })
  assertSuccess(result, 'Add record')
  zoneRecordsCache.delete(desired.zoneName)
  const createdId = result?.data?.id
  if (createdId) await setRecordNote(cloudnsUsername, cloudnsPassword, desired.zoneName, String(createdId), note, false)
}

/**
 * Swaps records of another type for the export's record, such as an ALIAS for a CNAME.
 *
 * ClouDNS can't change a record's type, and won't add the new record while the old one collides, so
 * the old ones go first and the new one is added straight after: the host is without a record only
 * between those two calls. If the add fails, the old records are put back as they were, note
 * included, so a failed switch leaves the host serving what it served before.
 */
async function replaceRecords(
  cloudnsUsername: string,
  cloudnsPassword: string,
  desired: DesiredRecord,
  ttlValue: string,
  note: string,
  replaced: CloudnsRecord[]
): Promise<void> {
  const { zoneName } = desired
  const deleted: CloudnsRecord[] = []
  try {
    for (const record of replaced) {
      const result = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'POST', '/dns/delete-record.json', {
        'domain-name': zoneName,
        'record-id': record.id,
      })
      assertSuccess(result, 'Delete record')
      deleted.push(record)
    }
    zoneRecordsCache.delete(zoneName)
    await addRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue, note)
  } catch (err) {
    zoneRecordsCache.delete(zoneName)
    const restored: string[] = []
    for (const record of deleted) {
      try {
        const old: DesiredRecord = {
          zoneName,
          hostName: record.host,
          type: record.type,
          value: record.record,
          ...(record.priority !== undefined && record.priority !== null && record.priority !== '' ? { priority: String(record.priority) } : {}),
          stackName: '',
          exportName: '',
        }
        await addRecord(cloudnsUsername, cloudnsPassword, old, String(record.ttl), record.note || '')
        restored.push(`${record.type} ${record.record}`)
      } catch (restoreErr) {
        console.error('ERROR could not restore', record.type, record.record, 'at', record.host || '(apex)', zoneName, '-', (restoreErr as Error).message)
      }
    }
    const lost = deleted.length - restored.length
    throw new Error(
      `Replace failed: ${(err as Error).message}. ` +
        (lost
          ? `${lost} of the old records could NOT be put back; fix ${desired.hostName || '(apex)'}.${zoneName} by hand`
          : restored.length
            ? `Put back ${restored.join(', ')}`
            : 'Nothing was deleted')
    )
  }
  await verifyRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue)
  const left = (await listZoneRecords(cloudnsUsername, cloudnsPassword, zoneName, true)).filter((record) => replaced.some((old) => old.id === record.id))
  if (left.length) throw new Error(`Verification failed: ${describe(left)} still at ${desired.hostName}.${zoneName} after the replace`)
}

/**
 * Reads the record back and complains if it is not what was just written.
 *
 * Without this the log reports intent rather than outcome, which is how a cutover that never
 * happened can look like a clean run. Note this confirms the stored record only — ClouDNS resolves
 * ALIAS targets on its own schedule, so what the zone *serves* can lag the record by a long way.
 */
async function verifyRecord(cloudnsUsername: string, cloudnsPassword: string, desired: DesiredRecord, ttlValue: string): Promise<void> {
  const records = await listZoneRecords(cloudnsUsername, cloudnsPassword, desired.zoneName, true)
  const stored = records.find((record) => record.host === desired.hostName && record.type === desired.type)
  if (!stored) {
    throw new Error(`Verification failed: ${desired.hostName}.${desired.zoneName} ${desired.type} is missing after write`)
  }
  if (stored.record !== desired.value || String(stored.ttl) !== String(ttlValue) || !samePriority(stored, desired)) {
    throw new Error(
      `Verification failed: ${desired.hostName}.${desired.zoneName} ${desired.type} is ${stored.record} (ttl ${stored.ttl}, priority ${stored.priority ?? '-'}), expected ${desired.value} (ttl ${ttlValue}, priority ${desired.priority ?? '-'})`
    )
  }
}

/** Whether a stored record has the preference the export asks for; only MX exports ask for one. */
function samePriority(stored: CloudnsRecord, desired: DesiredRecord): boolean {
  return desired.priority === undefined || String(stored.priority) === desired.priority
}

/**
 * Deletes managed records whose export no longer exists.
 *
 * Only records carrying this tool's note are considered, and when --stack was given only those
 * whose note names one of those stacks — otherwise syncing one stack would delete the records of
 * another.
 */
async function pruneOrphans(
  cloudnsUsername: string,
  cloudnsPassword: string,
  zoneNames: string[],
  desired: DesiredRecord[],
  stackScope: Set<string> | undefined,
  options: Options
): Promise<void> {
  const desiredKeys = new Set(desired.map((record) => recordKey(record.zoneName, record.hostName, record.type)))
  const orphans: { zoneName: string; record: CloudnsRecord }[] = []

  for (const zoneName of zoneNames) {
    for (const record of await listZoneRecords(cloudnsUsername, cloudnsPassword, zoneName, true)) {
      const stack = noteStackName(record)
      if (stack === undefined) continue // not ours
      if (stackScope && !stackScope.has(stack)) continue // another stack's
      if (desiredKeys.has(recordKey(zoneName, record.host, record.type))) continue // still wanted
      orphans.push({ zoneName, record })
    }
  }

  if (!orphans.length) {
    console.log('PRUNE none')
    return
  }

  for (const { zoneName, record } of orphans) {
    const name = record.host ? `${record.host}.${zoneName}` : zoneName
    console.log(options.dryRun ? 'WOULD PRUNE' : 'PRUNE', name, record.type, record.record, 'ZONE', zoneName)
  }

  const overCap = orphans.length > options.maxPrune
  if (options.dryRun) {
    if (overCap) console.warn('WARN', `A real run would refuse: ${orphans.length} records exceeds --max-prune ${options.maxPrune}`)
    return
  }
  if (overCap) {
    throw new Error(`Refusing to delete ${orphans.length} records in one run (limit ${options.maxPrune}); raise --max-prune if this is intended`)
  }

  for (const { zoneName, record } of orphans) {
    const result = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'POST', '/dns/delete-record.json', {
      'domain-name': zoneName,
      'record-id': record.id,
    })
    assertSuccess(result, 'Delete record')
  }
}

/**
 * Turns an export name into the record it describes: ClouDNS:<type>:<host labels...>.
 *
 * DKIM is the one form that is not a record type. An export name may only hold letters, digits,
 * colons and hyphens, and a DKIM record lives under `_domainkey`, which no export name can spell.
 * So ClouDNS:DKIM:<selector>:example:org stands for the CNAME <selector>._domainkey.example.org -
 * the shape SES Easy DKIM asks for, three of them per domain.
 *
 * DMARC is the same kind of form for `_dmarc`: ClouDNS:DMARC:example:org stands for the TXT record
 * _dmarc.example.org, whose text is the export value, such as `v=DMARC1; p=none`.
 */
export function parseExportName(exportName: string): { resourceType: string; resourceName: string } {
  const nameParts = exportName.split(':')
  if (nameParts[1] === 'DMARC') {
    const domainParts = nameParts.slice(2)
    if (domainParts.length < 2 || domainParts.some((part) => !part)) {
      throw new Error(`Export ${exportName} must be ClouDNS:DMARC:<domain labels>`)
    }
    return { resourceType: 'TXT', resourceName: `_dmarc.${domainParts.join('.')}` }
  }
  if (nameParts[1] === 'DKIM') {
    const [selector, ...domainParts] = nameParts.slice(2)
    if (!selector || domainParts.length < 2) {
      throw new Error(`Export ${exportName} must be ClouDNS:DKIM:<selector>:<domain labels>`)
    }
    return { resourceType: 'CNAME', resourceName: `${selector}._domainkey.${domainParts.join('.')}` }
  }
  return { resourceType: nameParts[1], resourceName: nameParts.slice(2).join('.') }
}

/**
 * Splits an export value into the record and, for MX, its preference: an MX export's value is
 * `<priority> <mail server>`, such as `1 mail.example.org`, as the record is written in a zone file.
 * Every other type's value is the record as-is.
 */
export function parseExportValue(exportName: string, resourceType: string, value: string): { value: string; priority?: string } {
  if (resourceType !== 'MX') return { value }
  const match = value.trim().match(/^(\d+)\s+(\S+)$/)
  if (!match) throw new Error(`Export ${exportName} must have the value "<priority> <mail server>", such as "1 mail.example.org"`)
  return { value: match[2], priority: String(Number(match[1])) }
}

export async function main() {
  // Parsed before the banner so --version and --help print only what a caller asked for.
  const options = parseArgs(process.argv.slice(2))
  console.log('ClouDNS CloudFormation Sync by Kenneth Falck <kennu@clouden.net> (C) Clouden Oy 2020-2026')

  if (!options.username || !options.passwordParameter) {
    console.error(USAGE)
    process.exit(1)
  }
  if (options.forcePrune && !options.zoneNames.length) {
    console.error('--force-prune needs at least one --zone: with no exports there is nothing to infer a zone from')
    process.exit(1)
  }

  const ssm = new SSMClient({})
  const zoneCache = {}

  const response = await ssm.send(
    new GetParameterCommand({
      Name: options.passwordParameter,
      WithDecryption: true,
    })
  )
  const cloudnsPassword = response.Parameter?.Value || ''

  // Collect everything the exports ask for before writing anything, so pruning can compare against
  // the complete picture rather than against whatever has been processed so far.
  const desired: DesiredRecord[] = []
  /** Every spelling of a stack that matched, so --stack can be given as a name or a full ARN. */
  const matchedStacks = new Set<string>()
  /** Short names only, which is the form ownership notes carry, so pruning can be scoped by them. */
  const matchedStackNames = new Set<string>()
  const cloudFormation = new CloudFormationClient({})
  let nextToken
  do {
    const response: ListExportsOutput = await cloudFormation.send(new ListExportsCommand({ NextToken: nextToken }))
    for (const exportObj of response.Exports || []) {
      const stackMatch = exportObj.ExportingStackId?.match(/^arn:[^:]+:cloudformation:[^:]+:[^:]+:stack\/([^/]+)\//)
      const stackName = stackMatch ? stackMatch[1] : exportObj.ExportingStackId || ''
      if (options.stackNames.length && !options.stackNames.includes(exportObj.ExportingStackId || '') && !options.stackNames.includes(stackName)) {
        continue
      }
      if (!exportObj.Name?.match(/^ClouDNS:/)) continue

      const { resourceType, resourceName } = parseExportName(exportObj.Name)
      const { value, priority } = parseExportValue(exportObj.Name, resourceType, exportObj.Value!)
      const { zoneName, hostName } = await autoDetectCloudnsHostAndZone(options.username, cloudnsPassword, resourceName, zoneCache)
      matchedStacks.add(stackName)
      matchedStackNames.add(stackName)
      if (exportObj.ExportingStackId) matchedStacks.add(exportObj.ExportingStackId)
      desired.push({
        zoneName,
        hostName,
        type: resourceType,
        value,
        ...(priority !== undefined ? { priority } : {}),
        stackName,
        exportName: exportObj.Name,
      })
    }
    nextToken = response.NextToken
  } while (nextToken)

  /**
   * A --stack that matched nothing is nearly always a typo or a stack that has not deployed yet.
   * It used to pass silently as a no-op; with --prune the same condition would look like "every
   * record is an orphan", so it is fatal there and a warning otherwise.
   *
   * --force-prune is the exception: a torn-down stack producing no exports is precisely the case it
   * exists for, and the caller has already had to name the zone explicitly to get this far.
   */
  for (const stackName of options.stackNames) {
    if (!matchedStacks.has(stackName)) {
      const message = `Stack ${stackName} produced no ClouDNS exports`
      if (options.prune && !options.forcePrune) throw new Error(`${message}; refusing to prune on an unverified stack name`)
      console.warn('WARN', message)
    }
  }

  await syncRecords(options.username, cloudnsPassword, desired, options.ttl, options.dryRun, options.prune)

  if (!options.prune) return

  if (!desired.length && !options.forcePrune) {
    console.warn('WARN No exports matched, so nothing is known to be wanted; skipping prune. Use --force-prune with --zone if this is a teardown.')
    return
  }

  const zoneNames = [...new Set([...options.zoneNames, ...desired.map((record) => record.zoneName)])]
  /**
   * Notes record the short stack name, so scoping on the raw --stack values would silently prune
   * nothing when one was given as an ARN. Both spellings go in: the resolved names cover the ARN
   * case, and the raw values cover --force-prune, where a torn-down stack resolves to nothing.
   */
  const stackScope = options.stackNames.length ? new Set([...matchedStackNames, ...options.stackNames]) : undefined
  await pruneOrphans(options.username, cloudnsPassword, zoneNames, desired, stackScope, options)
}
