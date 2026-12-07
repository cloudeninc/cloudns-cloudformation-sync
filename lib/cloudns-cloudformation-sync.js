"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.RefusedError = void 0;
exports.parseArgs = parseArgs;
exports.autoDetectCloudnsHostAndZone = autoDetectCloudnsHostAndZone;
exports.recordKey = recordKey;
exports.planRecord = planRecord;
exports.syncRecords = syncRecords;
exports.clearZoneCache = clearZoneCache;
exports.parseExportName = parseExportName;
exports.parseExportValue = parseExportValue;
exports.main = main;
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
const client_ssm_1 = require("@aws-sdk/client-ssm");
const client_cloudformation_1 = require("@aws-sdk/client-cloudformation");
const querystring = __importStar(require("querystring"));
// Load ~/.aws/config
process.env.AWS_SDK_LOAD_CONFIG = '1';
/** Marks a record as ours. Present in the note of every record this tool manages. */
const NOTE_MARKER = 'managed-by=cloudns-cloudformation-sync';
/** Most records one run will delete before refusing. Raise with --max-prune when it is genuinely more. */
const DEFAULT_MAX_PRUNE = 10;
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

AWS_PROFILE selects the AWS credentials, as usual. DEBUG=1 prints full stack traces on error.`;
function parseArgs(argv) {
    const options = {
        username: '',
        passwordParameter: '',
        ttl: '300',
        stackNames: [],
        zoneNames: [],
        prune: false,
        forcePrune: false,
        maxPrune: DEFAULT_MAX_PRUNE,
        dryRun: false,
    };
    /**
     * Anything not starting with "-" in the first position is the old positional form:
     * <username> <password-parameter> [ttl [stack...]]. Kept working so existing deploy scripts and
     * CI jobs do not have to change in the same release that adds pruning.
     */
    if (argv.length && !argv[0].startsWith('-')) {
        options.username = argv[0];
        options.passwordParameter = argv[1] || '';
        /**
         * Options are still honoured after the positional arguments. Treating a trailing "-n" as a
         * stack name instead is how a run the caller believed was a rehearsal writes for real — which
         * is exactly what happened the first time this was tested.
         */
        const rest = argv.slice(2);
        const flagIndex = rest.findIndex((arg) => arg.startsWith('-'));
        const positional = flagIndex === -1 ? rest : rest.slice(0, flagIndex);
        if (positional[0])
            options.ttl = positional[0];
        options.stackNames = positional.slice(1);
        if (flagIndex !== -1)
            applyFlags(rest.slice(flagIndex), options);
        return options;
    }
    applyFlags(argv, options);
    return options;
}
function applyFlags(argv, options) {
    const next = (index, flag) => {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith('-'))
            throw new Error(`Missing value for ${flag}`);
        return value;
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        switch (arg) {
            case '-u':
            case '--username':
                options.username = next(i, arg);
                i++;
                break;
            case '-p':
            case '--password-parameter':
                options.passwordParameter = next(i, arg);
                i++;
                break;
            case '-t':
            case '--ttl':
                options.ttl = next(i, arg);
                i++;
                break;
            case '-s':
            case '--stack':
                options.stackNames.push(next(i, arg));
                i++;
                break;
            case '-z':
            case '--zone':
                options.zoneNames.push(next(i, arg));
                i++;
                break;
            case '--prune':
                options.prune = true;
                break;
            case '--force-prune':
                options.prune = true;
                options.forcePrune = true;
                break;
            case '--max-prune': {
                const raw = next(i, arg);
                const parsed = Number(raw);
                // Number('abc') is NaN, and `orphans.length > NaN` is false — an unvalidated value here
                // would quietly remove the cap rather than tighten it.
                if (!Number.isInteger(parsed) || parsed < 0)
                    throw new Error(`--max-prune needs a non-negative integer, got: ${raw}`);
                options.maxPrune = parsed;
                i++;
                break;
            }
            case '-n':
            case '--dry-run':
                options.dryRun = true;
                break;
            case '-h':
            case '--help':
                console.log(USAGE);
                process.exit(0);
                break;
            case '-V':
            case '--version':
                console.log(require('../package.json').version);
                process.exit(0);
                break;
            default:
                throw new Error(`Unknown option: ${arg}`);
        }
    }
}
async function cloudnsRestCall(cloudnsUsername, cloudnsPassword, method, relativeUrl, queryOptions) {
    const fullUrl = 'https://api.cloudns.net' +
        relativeUrl +
        '?' +
        querystring.stringify(Object.assign({
            'sub-auth-user': cloudnsUsername,
            'auth-password': cloudnsPassword,
        }, queryOptions || {}));
    const response = await fetch(fullUrl, {
        method: method,
        headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
        },
    });
    if (!response.ok) {
        const errorText = await response.text();
        console.error('HTTP Error', response.status, response.statusText, errorText);
        throw new Error(errorText);
    }
    return (await response.json());
}
/**
 * ClouDNS reports failures in the body with HTTP 200, so a call is only successful if it says so.
 *
 * Treating "not the string Failed" as success is how a rejected write gets reported as done —
 * checked positively here instead.
 */
function assertSuccess(result, what) {
    const status = result === null || result === void 0 ? void 0 : result.status;
    if (status === 'Success' || status === 1 || status === '1')
        return;
    throw new Error(`${what} failed: ${(result === null || result === void 0 ? void 0 : result.statusDescription) || (result === null || result === void 0 ? void 0 : result.statusMessage) || JSON.stringify(result)}`);
}
/**
 * The ClouDNS zone a record name belongs to, and its host name within that zone.
 *
 * The most specific zone the account holds wins, the way DNS delegation does: with both example.org
 * and a delegated dev.example.org, www.dev.example.org goes into dev.example.org, because a record
 * written into example.org under that name is never served once the subdomain is delegated. Checked
 * from the full name down to two labels, so a name that is itself a zone gets the apex (empty host).
 */
async function autoDetectCloudnsHostAndZone(cloudnsUsername, cloudnsPassword, name, zoneCache) {
    const nameParts = name.split('.');
    for (let zoneLabels = nameParts.length; zoneLabels >= 2; zoneLabels--) {
        const zoneName = nameParts.slice(nameParts.length - zoneLabels).join('.');
        const zoneResponse = zoneCache[zoneName] ||
            (await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'GET', '/dns/get-zone-info.json', {
                'domain-name': zoneName,
            }));
        zoneCache[zoneName] = zoneResponse;
        if (zoneResponse.status === '1') {
            return {
                hostName: nameParts.slice(0, nameParts.length - zoneLabels).join('.'),
                zoneName: zoneName,
            };
        }
    }
    throw new Error('Zone Not Found: ' + name);
}
/**
 * Every record in a zone, notes included. Also the basis for finding orphans.
 *
 * Cached per run: looking a record up and then verifying it used to cost two whole-zone calls each,
 * so twenty exports meant forty listings against an API that rate limits. Any write invalidates the
 * zone, and verification always reads fresh, so a cached listing is never used to judge something
 * that has just changed.
 */
const zoneRecordsCache = new Map();
async function listZoneRecords(cloudnsUsername, cloudnsPassword, zoneName, fresh = false) {
    if (!fresh) {
        const cached = zoneRecordsCache.get(zoneName);
        if (cached)
            return cached;
    }
    const response = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'GET', '/dns/records.json', {
        'domain-name': zoneName,
        'include-notes': '1',
    });
    // An empty zone comes back as an empty array rather than an empty object.
    const records = !response || Array.isArray(response) ? [] : Object.values(response);
    zoneRecordsCache.set(zoneName, records);
    return records;
}
function ownershipNote(stackName, exportName) {
    return `${NOTE_MARKER} stack=${stackName} export=${exportName}`;
}
/** The stack named in a record's note, or undefined when the record is not ours. */
function noteStackName(record) {
    if (!record.note || record.note.indexOf(NOTE_MARKER) === -1)
        return undefined;
    const match = /stack=(\S+)/.exec(record.note);
    return match ? match[1] : '';
}
async function setRecordNote(cloudnsUsername, cloudnsPassword, zoneName, recordId, note, dryRun) {
    if (dryRun)
        return;
    const result = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'POST', '/dns/set-record-note.json', {
        'domain-name': zoneName,
        'record-id': recordId,
        note: note,
    });
    assertSuccess(result, 'Set record note');
    zoneRecordsCache.delete(zoneName);
}
/** An export this run won't write, for a reason a person has to resolve. Other exports still sync. */
class RefusedError extends Error {
}
exports.RefusedError = RefusedError;
/** The key an export claims a record under, in prune's and replace's sense. */
function recordKey(zoneName, hostName, type) {
    return `${zoneName}|${hostName}|${type}`;
}
/**
 * Whether two record types can't share a host. A CNAME can have nothing beside it, so it collides
 * with every other type, and every other type collides with a CNAME. ClouDNS refuses to add a record
 * that collides ("The ALIAS record for ... is colliding with the new one you are trying to add").
 */
function typesCollide(a, b) {
    return a !== b && (a === 'CNAME' || b === 'CNAME');
}
/**
 * Decides what an export needs, from the zone's records as they are now. Pure, so it can be tested
 * without ClouDNS.
 *
 * `wanted` holds the record keys every export in this run claims. A record of another type at the
 * same host is replaced only when this tool wrote it (its note) and no export still claims it: that
 * is an export that changed type, such as ALIAS to CNAME. A record added by hand, or one another
 * export still wants, is never touched; the export is refused instead, so a person can sort it out.
 */
function planRecord(records, desired, ttlValue, wanted) {
    const { zoneName, hostName, type, value } = desired;
    const name = hostName ? `${hostName}.${zoneName}` : zoneName;
    if (type === 'CNAME' && !hostName) {
        return { kind: 'refuse', reason: `${name} is the zone apex, where a CNAME can't go (the apex has SOA and NS records); export an ALIAS there` };
    }
    /**
     * Match on host and type across the whole zone rather than trusting a filtered query's first
     * entry. Taking whichever record happened to come back first meant that a host with more than one
     * record of a type had one of them updated at random while the other kept serving traffic.
     */
    const matching = records.filter((record) => record.host === hostName && record.type === type);
    if (matching.length > 1) {
        console.warn('WARN', name, type, 'has', matching.length, 'records; updating the first and leaving the rest');
    }
    const existing = matching[0];
    if (existing) {
        if (existing.record === value && String(existing.ttl) === String(ttlValue) && samePriority(existing, desired)) {
            // Adopts records created before ownership notes existed, and repairs a note that drifted.
            return { kind: existing.note === ownershipNote(desired.stackName, desired.exportName) ? 'ok' : 'adopt', existing };
        }
        return { kind: 'update', existing };
    }
    const colliding = records.filter((record) => record.host === hostName && typesCollide(record.type, type));
    if (!colliding.length)
        return { kind: 'create' };
    const byHand = colliding.filter((record) => noteStackName(record) === undefined);
    if (byHand.length) {
        return {
            kind: 'refuse',
            reason: `${name} has ${describe(byHand)} without this tool's note, so it was added by hand; remove it by hand to let the ${type} in`,
        };
    }
    const stillWanted = colliding.filter((record) => wanted.has(recordKey(zoneName, record.host, record.type)));
    if (stillWanted.length) {
        return { kind: 'refuse', reason: `${name} ${type} collides with ${describe(stillWanted)}, which another export still claims` };
    }
    return { kind: 'replace', replaced: colliding };
}
function describe(records) {
    return records.map((record) => `${record.type} ${record.record}`).join(', ');
}
/** Writes what planRecord decided. Throws when the export is refused or a write fails. */
async function createOrUpdateCloudnsResource(cloudnsUsername, cloudnsPassword, desired, ttlValue, wanted, dryRun) {
    const { zoneName, hostName, type, value } = desired;
    const name = hostName ? `${hostName}.${zoneName}` : zoneName;
    const note = ownershipNote(desired.stackName, desired.exportName);
    const records = await listZoneRecords(cloudnsUsername, cloudnsPassword, zoneName);
    const action = planRecord(records, desired, ttlValue, wanted);
    switch (action.kind) {
        case 'refuse':
            console.log('REFUSE', name, type, value, 'ZONE', zoneName, 'HOST', hostName);
            throw new RefusedError(action.reason);
        case 'ok':
            console.log('OK', name, type, ttlValue, value, 'ZONE', zoneName, 'HOST', hostName);
            return;
        case 'adopt':
            console.log('ADOPT', name, type, ttlValue, value, 'ZONE', zoneName, 'HOST', hostName);
            await setRecordNote(cloudnsUsername, cloudnsPassword, zoneName, action.existing.id, note, dryRun);
            return;
        case 'update': {
            console.log('UPDATE', name, type, ttlValue, value, 'ZONE', zoneName, 'HOST', hostName);
            if (dryRun)
                return;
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
            });
            assertSuccess(result, 'Modify record');
            await setRecordNote(cloudnsUsername, cloudnsPassword, zoneName, action.existing.id, note, dryRun);
            await verifyRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue);
            return;
        }
        case 'create':
            console.log('CREATE', name, type, ttlValue, value, 'ZONE', zoneName, 'HOST', hostName);
            if (dryRun)
                return;
            await addRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue, note);
            await verifyRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue);
            return;
        case 'replace':
            console.log('REPLACE', name, describe(action.replaced), '->', type, ttlValue, value, 'ZONE', zoneName, 'HOST', hostName);
            if (dryRun)
                return;
            await replaceRecords(cloudnsUsername, cloudnsPassword, desired, ttlValue, note, action.replaced);
            return;
    }
}
/**
 * Writes every export's record. A refused export (a CNAME at an apex, or one blocked by a record
 * added by hand) doesn't stop the others, which still sync; the run fails at the end, before
 * pruning, so the deploy shows it. Any other error stops the run at once, as before.
 */
async function syncRecords(cloudnsUsername, cloudnsPassword, desired, ttlValue, dryRun, prune = false) {
    const wanted = new Set(desired.map((record) => recordKey(record.zoneName, record.hostName, record.type)));
    const refused = [];
    for (const record of desired) {
        try {
            await createOrUpdateCloudnsResource(cloudnsUsername, cloudnsPassword, record, ttlValue, wanted, dryRun);
        }
        catch (err) {
            if (!(err instanceof RefusedError))
                throw err;
            console.error('ERROR', err.message);
            refused.push(err.message);
        }
    }
    if (refused.length) {
        throw new Error(`${refused.length} export${refused.length === 1 ? '' : 's'} refused${prune ? ', so nothing was pruned' : ''}: ${refused.join('; ')}`);
    }
}
/** Forgets the cached zone listings, between tests. */
function clearZoneCache() {
    zoneRecordsCache.clear();
}
async function addRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue, note) {
    var _a;
    const result = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'POST', '/dns/add-record.json', {
        'domain-name': desired.zoneName,
        host: desired.hostName,
        'record-type': desired.type,
        record: desired.value,
        ttl: ttlValue,
        ...(desired.priority !== undefined ? { priority: desired.priority } : {}),
    });
    assertSuccess(result, 'Add record');
    zoneRecordsCache.delete(desired.zoneName);
    const createdId = (_a = result === null || result === void 0 ? void 0 : result.data) === null || _a === void 0 ? void 0 : _a.id;
    if (createdId)
        await setRecordNote(cloudnsUsername, cloudnsPassword, desired.zoneName, String(createdId), note, false);
}
/**
 * Swaps records of another type for the export's record, such as an ALIAS for a CNAME.
 *
 * ClouDNS can't change a record's type, and won't add the new record while the old one collides, so
 * the old ones go first and the new one is added straight after: the host is without a record only
 * between those two calls. If the add fails, the old records are put back as they were, note
 * included, so a failed switch leaves the host serving what it served before.
 */
async function replaceRecords(cloudnsUsername, cloudnsPassword, desired, ttlValue, note, replaced) {
    const { zoneName } = desired;
    const deleted = [];
    try {
        for (const record of replaced) {
            const result = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'POST', '/dns/delete-record.json', {
                'domain-name': zoneName,
                'record-id': record.id,
            });
            assertSuccess(result, 'Delete record');
            deleted.push(record);
        }
        zoneRecordsCache.delete(zoneName);
        await addRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue, note);
    }
    catch (err) {
        zoneRecordsCache.delete(zoneName);
        const restored = [];
        for (const record of deleted) {
            try {
                const old = {
                    zoneName,
                    hostName: record.host,
                    type: record.type,
                    value: record.record,
                    ...(record.priority !== undefined && record.priority !== null && record.priority !== '' ? { priority: String(record.priority) } : {}),
                    stackName: '',
                    exportName: '',
                };
                await addRecord(cloudnsUsername, cloudnsPassword, old, String(record.ttl), record.note || '');
                restored.push(`${record.type} ${record.record}`);
            }
            catch (restoreErr) {
                console.error('ERROR could not restore', record.type, record.record, 'at', record.host || '(apex)', zoneName, '-', restoreErr.message);
            }
        }
        const lost = deleted.length - restored.length;
        throw new Error(`Replace failed: ${err.message}. ` +
            (lost
                ? `${lost} of the old records could NOT be put back; fix ${desired.hostName || '(apex)'}.${zoneName} by hand`
                : restored.length
                    ? `Put back ${restored.join(', ')}`
                    : 'Nothing was deleted'));
    }
    await verifyRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue);
    const left = (await listZoneRecords(cloudnsUsername, cloudnsPassword, zoneName, true)).filter((record) => replaced.some((old) => old.id === record.id));
    if (left.length)
        throw new Error(`Verification failed: ${describe(left)} still at ${desired.hostName}.${zoneName} after the replace`);
}
/**
 * Reads the record back and complains if it is not what was just written.
 *
 * Without this the log reports intent rather than outcome, which is how a cutover that never
 * happened can look like a clean run. Note this confirms the stored record only — ClouDNS resolves
 * ALIAS targets on its own schedule, so what the zone *serves* can lag the record by a long way.
 */
async function verifyRecord(cloudnsUsername, cloudnsPassword, desired, ttlValue) {
    var _a, _b;
    const records = await listZoneRecords(cloudnsUsername, cloudnsPassword, desired.zoneName, true);
    const stored = records.find((record) => record.host === desired.hostName && record.type === desired.type);
    if (!stored) {
        throw new Error(`Verification failed: ${desired.hostName}.${desired.zoneName} ${desired.type} is missing after write`);
    }
    if (stored.record !== desired.value || String(stored.ttl) !== String(ttlValue) || !samePriority(stored, desired)) {
        throw new Error(`Verification failed: ${desired.hostName}.${desired.zoneName} ${desired.type} is ${stored.record} (ttl ${stored.ttl}, priority ${(_a = stored.priority) !== null && _a !== void 0 ? _a : '-'}), expected ${desired.value} (ttl ${ttlValue}, priority ${(_b = desired.priority) !== null && _b !== void 0 ? _b : '-'})`);
    }
}
/** Whether a stored record has the preference the export asks for; only MX exports ask for one. */
function samePriority(stored, desired) {
    return desired.priority === undefined || String(stored.priority) === desired.priority;
}
/**
 * Deletes managed records whose export no longer exists.
 *
 * Only records carrying this tool's note are considered, and when --stack was given only those
 * whose note names one of those stacks — otherwise syncing one stack would delete the records of
 * another.
 */
async function pruneOrphans(cloudnsUsername, cloudnsPassword, zoneNames, desired, stackScope, options) {
    const desiredKeys = new Set(desired.map((record) => recordKey(record.zoneName, record.hostName, record.type)));
    const orphans = [];
    for (const zoneName of zoneNames) {
        for (const record of await listZoneRecords(cloudnsUsername, cloudnsPassword, zoneName, true)) {
            const stack = noteStackName(record);
            if (stack === undefined)
                continue; // not ours
            if (stackScope && !stackScope.has(stack))
                continue; // another stack's
            if (desiredKeys.has(recordKey(zoneName, record.host, record.type)))
                continue; // still wanted
            orphans.push({ zoneName, record });
        }
    }
    if (!orphans.length) {
        console.log('PRUNE none');
        return;
    }
    for (const { zoneName, record } of orphans) {
        const name = record.host ? `${record.host}.${zoneName}` : zoneName;
        console.log(options.dryRun ? 'WOULD PRUNE' : 'PRUNE', name, record.type, record.record, 'ZONE', zoneName);
    }
    const overCap = orphans.length > options.maxPrune;
    if (options.dryRun) {
        if (overCap)
            console.warn('WARN', `A real run would refuse: ${orphans.length} records exceeds --max-prune ${options.maxPrune}`);
        return;
    }
    if (overCap) {
        throw new Error(`Refusing to delete ${orphans.length} records in one run (limit ${options.maxPrune}); raise --max-prune if this is intended`);
    }
    for (const { zoneName, record } of orphans) {
        const result = await cloudnsRestCall(cloudnsUsername, cloudnsPassword, 'POST', '/dns/delete-record.json', {
            'domain-name': zoneName,
            'record-id': record.id,
        });
        assertSuccess(result, 'Delete record');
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
function parseExportName(exportName) {
    const nameParts = exportName.split(':');
    if (nameParts[1] === 'DMARC') {
        const domainParts = nameParts.slice(2);
        if (domainParts.length < 2 || domainParts.some((part) => !part)) {
            throw new Error(`Export ${exportName} must be ClouDNS:DMARC:<domain labels>`);
        }
        return { resourceType: 'TXT', resourceName: `_dmarc.${domainParts.join('.')}` };
    }
    if (nameParts[1] === 'DKIM') {
        const [selector, ...domainParts] = nameParts.slice(2);
        if (!selector || domainParts.length < 2) {
            throw new Error(`Export ${exportName} must be ClouDNS:DKIM:<selector>:<domain labels>`);
        }
        return { resourceType: 'CNAME', resourceName: `${selector}._domainkey.${domainParts.join('.')}` };
    }
    return { resourceType: nameParts[1], resourceName: nameParts.slice(2).join('.') };
}
/**
 * Splits an export value into the record and, for MX, its preference: an MX export's value is
 * `<priority> <mail server>`, such as `1 mail.example.org`, as the record is written in a zone file.
 * Every other type's value is the record as-is.
 */
function parseExportValue(exportName, resourceType, value) {
    if (resourceType !== 'MX')
        return { value };
    const match = value.trim().match(/^(\d+)\s+(\S+)$/);
    if (!match)
        throw new Error(`Export ${exportName} must have the value "<priority> <mail server>", such as "1 mail.example.org"`);
    return { value: match[2], priority: String(Number(match[1])) };
}
async function main() {
    var _a, _b, _c;
    // Parsed before the banner so --version and --help print only what a caller asked for.
    const options = parseArgs(process.argv.slice(2));
    console.log('ClouDNS CloudFormation Sync by Kenneth Falck <kennu@clouden.net> (C) Clouden Oy 2020-2026');
    if (!options.username || !options.passwordParameter) {
        console.error(USAGE);
        process.exit(1);
    }
    if (options.forcePrune && !options.zoneNames.length) {
        console.error('--force-prune needs at least one --zone: with no exports there is nothing to infer a zone from');
        process.exit(1);
    }
    const ssm = new client_ssm_1.SSMClient({});
    const zoneCache = {};
    const response = await ssm.send(new client_ssm_1.GetParameterCommand({
        Name: options.passwordParameter,
        WithDecryption: true,
    }));
    const cloudnsPassword = ((_a = response.Parameter) === null || _a === void 0 ? void 0 : _a.Value) || '';
    // Collect everything the exports ask for before writing anything, so pruning can compare against
    // the complete picture rather than against whatever has been processed so far.
    const desired = [];
    /** Every spelling of a stack that matched, so --stack can be given as a name or a full ARN. */
    const matchedStacks = new Set();
    /** Short names only, which is the form ownership notes carry, so pruning can be scoped by them. */
    const matchedStackNames = new Set();
    const cloudFormation = new client_cloudformation_1.CloudFormationClient({});
    let nextToken;
    do {
        const response = await cloudFormation.send(new client_cloudformation_1.ListExportsCommand({ NextToken: nextToken }));
        for (const exportObj of response.Exports || []) {
            const stackMatch = (_b = exportObj.ExportingStackId) === null || _b === void 0 ? void 0 : _b.match(/^arn:[^:]+:cloudformation:[^:]+:[^:]+:stack\/([^/]+)\//);
            const stackName = stackMatch ? stackMatch[1] : exportObj.ExportingStackId || '';
            if (options.stackNames.length && !options.stackNames.includes(exportObj.ExportingStackId || '') && !options.stackNames.includes(stackName)) {
                continue;
            }
            if (!((_c = exportObj.Name) === null || _c === void 0 ? void 0 : _c.match(/^ClouDNS:/)))
                continue;
            const { resourceType, resourceName } = parseExportName(exportObj.Name);
            const { value, priority } = parseExportValue(exportObj.Name, resourceType, exportObj.Value);
            const { zoneName, hostName } = await autoDetectCloudnsHostAndZone(options.username, cloudnsPassword, resourceName, zoneCache);
            matchedStacks.add(stackName);
            matchedStackNames.add(stackName);
            if (exportObj.ExportingStackId)
                matchedStacks.add(exportObj.ExportingStackId);
            desired.push({
                zoneName,
                hostName,
                type: resourceType,
                value,
                ...(priority !== undefined ? { priority } : {}),
                stackName,
                exportName: exportObj.Name,
            });
        }
        nextToken = response.NextToken;
    } while (nextToken);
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
            const message = `Stack ${stackName} produced no ClouDNS exports`;
            if (options.prune && !options.forcePrune)
                throw new Error(`${message}; refusing to prune on an unverified stack name`);
            console.warn('WARN', message);
        }
    }
    await syncRecords(options.username, cloudnsPassword, desired, options.ttl, options.dryRun, options.prune);
    if (!options.prune)
        return;
    if (!desired.length && !options.forcePrune) {
        console.warn('WARN No exports matched, so nothing is known to be wanted; skipping prune. Use --force-prune with --zone if this is a teardown.');
        return;
    }
    const zoneNames = [...new Set([...options.zoneNames, ...desired.map((record) => record.zoneName)])];
    /**
     * Notes record the short stack name, so scoping on the raw --stack values would silently prune
     * nothing when one was given as an ARN. Both spellings go in: the resolved names cover the ARN
     * case, and the raw values cover --force-prune, where a torn-down stack resolves to nothing.
     */
    const stackScope = options.stackNames.length ? new Set([...matchedStackNames, ...options.stackNames]) : undefined;
    await pruneOrphans(options.username, cloudnsPassword, zoneNames, desired, stackScope, options);
}
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiY2xvdWRucy1jbG91ZGZvcm1hdGlvbi1zeW5jLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsiLi4vc3JjL2Nsb3VkbnMtY2xvdWRmb3JtYXRpb24tc3luYy50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQTs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0dBdUNHO0FBQ0gsb0RBQW9FO0FBQ3BFLDBFQUE0RztBQUM1RyxNQUFZLFdBQVcsd0NBQW1CO0FBRTFDLHFCQUFxQjtBQUNyQixPQUFPLENBQUMsR0FBRyxDQUFDLG1CQUFtQixHQUFHLEdBQUcsQ0FBQTtBQUVyQyxxRkFBcUY7QUFDckYsTUFBTSxXQUFXLEdBQUcsd0NBQXdDLENBQUE7QUFFNUQsMEdBQTBHO0FBQzFHLE1BQU0saUJBQWlCLEdBQUcsRUFBRSxDQUFBO0FBcUM1QixNQUFNLEtBQUssR0FBRzs7Ozs7Ozs7Ozs7OzJFQVk2RCxpQkFBaUI7Ozs7OzhGQUtFLENBQUE7QUFFOUYsbUJBQTBCLElBQWM7SUFDdEMsTUFBTSxPQUFPLEdBQVk7UUFDdkIsUUFBUSxFQUFFLEVBQUU7UUFDWixpQkFBaUIsRUFBRSxFQUFFO1FBQ3JCLEdBQUcsRUFBRSxLQUFLO1FBQ1YsVUFBVSxFQUFFLEVBQUU7UUFDZCxTQUFTLEVBQUUsRUFBRTtRQUNiLEtBQUssRUFBRSxLQUFLO1FBQ1osVUFBVSxFQUFFLEtBQUs7UUFDakIsUUFBUSxFQUFFLGlCQUFpQjtRQUMzQixNQUFNLEVBQUUsS0FBSztLQUNkLENBQUE7SUFFRDs7OztPQUlHO0lBQ0gsSUFBSSxJQUFJLENBQUMsTUFBTSxJQUFJLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBQyxDQUFDLFVBQVUsQ0FBQyxHQUFHLENBQUMsRUFBRSxDQUFDO1FBQzVDLE9BQU8sQ0FBQyxRQUFRLEdBQUcsSUFBSSxDQUFDLENBQUMsQ0FBQyxDQUFBO1FBQzFCLE9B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RyxPQUFPLENBQUMsU0FBUyxFQUFFLEdBQUcsT0FBTyxDQUFDLEdBQUcsQ0FBQyxDQUFDLE1BQU0sRUFBRSxFQUFFLENBQUMsTUFBTSxDQUFDLFFBQVEsQ0FBQyxDQUFDLENBQUMsQ0FBQyxDQUFBO0lBQ25HOzs7O09BSUc7SUFDSCxNQUFNLFVBQVUsR0FBRyxPQUFPLENBQUMsVUFBVSxDQUFDLE1BQU0sQ0FBQyxDQUFDLENBQUMsSUFBSSxHQUFHLENBQUMsQ0FBQyxHQUFHLGlCQUFpQixFQUFFLEdBQUcsT0FBTyxDQUFDLFVBQVUsQ0FBQyxDQUFDLENBQUMsQ0FBQyxDQUFDLFNBQVMsQ0FBQTtJQUNqSCxNQUFNLFlBQVksQ0FBQyxPQUFPLENBQUMsUUFBUSxFQUFFLGVBQWUsRUFBRSxTQUFTLEVBQUUsT0FBTyxFQUFFLFVBQVUsRUFBRSxPQUFPLENBQUMsQ0FBQTtBQUNoRyxDQUFDIiwic291cmNlc0NvbnRlbnQiOlsiLyoqXG4gKiBSZWFkIEFXUyBDbG91ZEZvcm1hdGlvbiBFeHBvcnRzIGFuZCBhdXRvZ2VuZXJhdGUgQ2xvdUROUyByZWNvcmRzIGJhc2VkIG9uIHRoZWlyIG5hbWVzIGFuZCB2YWx1ZXMuXG4gKiBLZW5uZXRoIEZhbGNrIDxrZW5udUBjbG91ZGVuLm5ldD4gKEMpIENsb3VkZW4gT3kgMjAyMC0yMDI2XG4gKlxuICogVGhpcyB0b29sIGNhbiBiZSB1c2VkIHRvIGF1dG9nZW5lcmF0ZSBDbG91RE5TIHJlY29yZHMgZm9yIENsb3VkRm9ybWF0aW9uIHJlc291cmNlcyBsaWtlXG4gKiBDbG91ZEZyb250IGRpc3RyaWJ1dGlvbnMgYW5kIEFQSSBHYXRld2F5IGRvbWFpbnMuXG4gKlxuICogQ2xvdWRGb3JtYXRpb24gZXhwb3J0IG5hbWUgbXVzdCBzcGVjaWZ5IHRoZSByZXNvdXJjZSB0eXBlIGFuZCByZWNvcmQgaG9zdG5hbWUgYXMgZm9sbG93czpcbiAqIENsb3VETlM6Q05BTUU6bXlob3N0OmV4YW1wbGU6b3JnXG4gKlxuICogQ2xvdWRGb3JtYXRpb24gZXhwb3J0IHZhbHVlIG11c3Qgc3BlY2lmeSB0aGUgcmVjb3JkIHZhbHVlIGFzLWlzIChmb3IgaW5zdGFuY2UsIGEgZGlzdHJpYnV0aW9uIGRvbWFpbiBuYW1lKTpcbiAqIHh4eHh4eHh4eHh4eHh4LmNsb3VkZnJvbnQubmV0XG4gKlxuICogVGhlIGFib3ZlIGV4YW1wbGUgd2lsbCBnZW5lcmF0ZSB0aGUgZm9sbG93aW5nIHJlY29yZCBpbiB0aGUgQ2xvdUROUyB6b25lIGV4YW1wbGUub3JnOlxuICogbXlob3N0LmV4YW1wbGUub3JnIENOQU1FIHh4eHh4eHh4eHh4eHh4LmNsb3VkZnJvbnQubmV0XG4gKlxuICogT3RoZXIgcmVzb3VyY2UgdHlwZXMgYXJlIGFsc28gYWxsb3dlZCAoQSwgQUFBQSwgQUxJQVMsIGV0YykuXG4gKlxuICogIyMgT3duZXJzaGlwIGFuZCBwcnVuaW5nXG4gKlxuICogRXZlcnkgcmVjb3JkIHRoaXMgdG9vbCB3cml0ZXMgaXMgc3RhbXBlZCB3aXRoIGEgQ2xvdUROUyByZWNvcmQgbm90ZSBuYW1pbmcgdGhlIHRvb2wsIHRoZSBzdGFja1xuICogd2hvc2UgZXhwb3J0IHByb2R1Y2VkIGl0LCBhbmQgdGhhdCBleHBvcnQuIFRoZSBub3RlIGlzIHdoYXQgbWFrZXMgZGVsZXRpb24gc2FmZTogYSB6b25lIGhvbGRzXG4gKiBwbGVudHkgb2YgcmVjb3JkcyBub2JvZHkgaGVyZSBjcmVhdGVkLCBhbmQgd2l0aG91dCBhIG1hcmtlciB0aGVyZSBpcyBubyB3YXkgdG8gdGVsbCBhbiBvcnBoYW5cbiAqIGxlZnQgYmVoaW5kIGJ5IGEgZGVsZXRlZCBleHBvcnQgZnJvbSBzb21ldGhpbmcgYSBodW1hbiBhZGRlZCBieSBoYW5kLiBSZWNvcmRzIHdpdGhvdXQgdGhlIG1hcmtlclxuICogYXJlIG5ldmVyIGNhbmRpZGF0ZXMgZm9yIGRlbGV0aW9uLlxuICpcbiAqIFN0YW1waW5nIGhhcHBlbnMgb24gZXZlcnkgc3luYywgc28gcmVjb3JkcyBjcmVhdGVkIGJlZm9yZSB0aGlzIGZlYXR1cmUgYXJlIGFkb3B0ZWQgdGhlIG5leHQgdGltZVxuICogdGhleSBhcmUgc2Vlbi4gVGhhdCBpcyBzYWZlIGJlY2F1c2UgYSByZWNvcmQgaXMgb25seSBldmVyIHN0YW1wZWQgd2hlbiBhbiBleHBvcnQgY3VycmVudGx5IGNsYWltc1xuICogaXQg4oCUIHRoZSB0b29sIGlzIGFscmVhZHkgb3ZlcndyaXRpbmcgdGhhdCByZWNvcmQncyB2YWx1ZSwgc28gaXQgYWxyZWFkeSBvd25zIGl0LlxuICpcbiAqIFBydW5pbmcgaXMgb3B0LWluIGFuZCBuZXZlciBoYXBwZW5zIGJ5IGFjY2lkZW50OlxuICpcbiAqICAgLS1wcnVuZSAgICAgICAgZGVsZXRlIG1hbmFnZWQgcmVjb3JkcyB3aG9zZSBleHBvcnQgaXMgZ29uZSwgYnV0IG9ubHkgd2hlbiB0aGlzIHJ1biBhY3R1YWxseVxuICogICAgICAgICAgICAgICAgICBmb3VuZCBleHBvcnRzLiBBbiBlbXB0eSBleHBvcnQgc2V0IGlzIGZhciBtb3JlIGxpa2VseSBhIHdyb25nIC0tc3RhY2sgb3IgYW4gQVdTXG4gKiAgICAgICAgICAgICAgICAgIGVycm9yIHRoYW4gYSBnZW51aW5lIGluc3RydWN0aW9uIHRvIGRlbGV0ZSBldmVyeSByZWNvcmQuXG4gKiAgIC0tZm9yY2UtcHJ1bmUgIGFsc28gcHJ1bmUgd2hlbiB0aGUgZXhwb3J0IHNldCBpcyBlbXB0eSwgZm9yIHRoZSByZWFsIHRlYXJkb3duIGNhc2UuIFJlcXVpcmVzIGFuXG4gKiAgICAgICAgICAgICAgICAgIGV4cGxpY2l0IC0tem9uZSwgYmVjYXVzZSB3aXRoIG5vIGV4cG9ydHMgdGhlcmUgaXMgbm90aGluZyB0byBpbmZlciBhIHpvbmUgZnJvbS5cbiAqXG4gKiBBIGNhcCBvbiBob3cgbWFueSByZWNvcmRzIG9uZSBydW4gbWF5IGRlbGV0ZSBhcHBsaWVzIHRvIGJvdGguXG4gKi9cbmltcG9ydCB7IFNTTUNsaWVudCwgR2V0UGFyYW1ldGVyQ29tbWFuZCB9IGZyb20gJ0Bhd3Mtc2RrL2NsaWVudC1zc20nXG5pbXBvcnQgeyBDbG91ZEZvcm1hdGlvbkNsaWVudCwgTGlzdEV4cG9ydHNDb21tYW5kLCBMaXN0RXhwb3J0c091dHB1dCB9IGZyb20gJ0Bhd3Mtc2RrL2NsaWVudC1jbG91ZGZvcm1hdGlvbidcbmltcG9ydCAqIGFzIHF1ZXJ5c3RyaW5nIGZyb20gJ3F1ZXJ5c3RyaW5nJ1xuXG4vLyBMb2FkIH4vLmF3cy9jb25maWdcbnByb2Nlc3MuZW52LkFXU19TREtfTE9BRF9DT05GSUcgPSAnMSdcblxuLyoqIE1hcmtzIGEgcmVjb3JkIGFzIG91cnMuIFByZXNlbnQgaW4gdGhlIG5vdGUgb2YgZXZlcnkgcmVjb3JkIHRoaXMgdG9vbCBtYW5hZ2VzLiAqL1xuY29uc3QgTk9URV9NQVJLRVIgPSAnbWFuYWdlZC1ieT1jbG91ZG5zLWNsb3VkZm9ybWF0aW9uLXN5bmMnXG5cbi8qKiBNb3N0IHJlY29yZHMgb25lIHJ1biB3aWxsIGRlbGV0ZSBiZWZvcmUgcmVmdXNpbmcuIFJhaXNlIHdpdGggLS1tYXgtcHJ1bmUgd2hlbiBpdCBpcyBnZW51aW5lbHkgbW9yZS4gKi9cbmNvbnN0IERFRkFVTFRfTUFYX1BSVU5FID0gMTBcblxudHlwZSBDbG91ZG5zUmVzdENhbGxSZXNwb25zZSA9IGFueVxuXG5pbnRlcmZhY2UgT3B0aW9ucyB7XG4gIHVzZXJuYW1lOiBzdHJpbmdcbiAgcGFzc3dvcmRQYXJhbWV0ZXI6IHN0cmluZ1xuICB0dGw6IHN0cmluZ1xuICBzdGFja05hbWVzOiBzdHJpbmdbXVxuICB6b25lTmFtZXM6IHN0cmluZ1tdXG4gIHBydW5lOiBib29sZWFuXG4gIGZvcmNlUHJ1bmU6IGJvb2xlYW5cbiAgbWF4UHJ1bmU6IG51bWJlclxuICBkcnlSdW46IGJvb2xlYW5cbn1cblxuZXhwb3J0IGludGVyZmFjZSBEZXNpcmVkUmVjb3JkIHtcbiAgem9uZU5hbWU6IHN0cmluZ1xuICBob3N0TmFtZTogc3RyaW5nXG4gIHR5cGU6IHN0cmluZ1xuICB2YWx1ZTogc3RyaW5nXG4gIC8qKiBNWCBvbmx5OiB0aGUgcHJlZmVyZW5jZSwgZnJvbSB0aGUgZXhwb3J0IHZhbHVlJ3MgZmlyc3Qgd29yZCAqL1xuICBwcmlvcml0eT86IHN0cmluZ1xuICBzdGFja05hbWU6IHN0cmluZ1xuICBleHBvcnROYW1lOiBzdHJpbmdcbn1cblxuZXhwb3J0IGludGVyZmFjZSBDbG91ZG5zUmVjb3JkIHtcbiAgaWQ6IHN0cmluZ1xuICBob3N0OiBzdHJpbmdcbiAgdHlwZTogc3RyaW5nXG4gIHR0bDogc3RyaW5nXG4gIHJlY29yZDogc3RyaW5nXG4gIHByaW9yaXR5Pzogc3RyaW5nIHwgbnVtYmVyXG4gIG5vdGU/OiBzdHJpbmdcbn1cblxuY29uc3QgVVNBR0UgPSBgQ2xvdUROUyBDbG91ZEZvcm1hdGlvbiBTeW5jXG5cblVzYWdlOiBjbG91ZG5zLWNsb3VkZm9ybWF0aW9uLXN5bmMgLXUgPHVzZXJuYW1lPiAtcCA8cGFzc3dvcmQtcGFyYW1ldGVyPiBbb3B0aW9uc11cbiAgICAgICBjbG91ZG5zLWNsb3VkZm9ybWF0aW9uLXN5bmMgPHVzZXJuYW1lPiA8cGFzc3dvcmQtcGFyYW1ldGVyPiBbdHRsIFtzdGFjay4uLl1dICAgKGxlZ2FjeSlcblxuICAtdSwgLS11c2VybmFtZSA8bmFtZT4gICAgICAgICBDbG91RE5TIEFQSSBzdWItYXV0aC11c2VyXG4gIC1wLCAtLXBhc3N3b3JkLXBhcmFtZXRlciA8cD4gIFNTTSBwYXJhbWV0ZXIgaG9sZGluZyB0aGUgZW5jcnlwdGVkIENsb3VETlMgQVBJIHBhc3N3b3JkXG4gIC10LCAtLXR0bCA8c2Vjb25kcz4gICAgICAgICAgIFRUTCBmb3IgZ2VuZXJhdGVkIHJlY29yZHMgKGRlZmF1bHQgMzAwKVxuICAtcywgLS1zdGFjayA8bmFtZXxhcm4+ICAgICAgICBMaW1pdCB0byB0aGlzIENsb3VkRm9ybWF0aW9uIHN0YWNrOyByZXBlYXRhYmxlXG4gIC16LCAtLXpvbmUgPG5hbWU+ICAgICAgICAgICAgIEFsc28gc2NhbiB0aGlzIHpvbmUgd2hlbiBwcnVuaW5nOyByZXBlYXRhYmxlXG4gICAgICAtLXBydW5lICAgICAgICAgICAgICAgICAgIERlbGV0ZSBtYW5hZ2VkIHJlY29yZHMgd2hvc2UgZXhwb3J0IGlzIGdvbmVcbiAgICAgIC0tZm9yY2UtcHJ1bmUgICAgICAgICAgICAgQWxzbyBwcnVuZSB3aGVuIG5vIGV4cG9ydHMgd2VyZSBmb3VuZDsgcmVxdWlyZXMgLS16b25lXG4gICAgICAtLW1heC1wcnVuZSA8bj4gICAgICAgICAgIE1vc3QgcmVjb3JkcyBvbmUgcnVuIG1heSBkZWxldGUgKGRlZmF1bHQgJHtERUZBVUxUX01BWF9QUlVORX0pXG4gIC1uLCAtLWRyeS1ydW4gICAgICAgICAgICAgICAgIFJlcG9ydCB3aGF0IHdvdWxkIGNoYW5nZSB3aXRob3V0IGNoYW5naW5nIGl0XG4gIC1oLCAtLWhlbHAgICAgICAgICAgICAgICAgICAgIFNob3cgdGhpcyBoZWxwXG4gIC1WLCAtLXZlcnNpb24gICAgICAgICAgICAgICAgIFNob3cgdGhlIHZlcnNpb25cblxuQVdTX1BST0ZJTEUgc2VsZWN0cyB0aGUgQVdTIGNyZWRlbnRpYWxzLCBhcyB1c3VhbC4gREVCVUc9MSBwcmludHMgZnVsbCBzdGFjayB0cmFjZXMgb24gZXJyb3IuYFxuXG5leHBvcnQgZnVuY3Rpb24gcGFyc2VBcmdzKGFyZ3Y6IHN0cmluZ1tdKTogT3B0aW9ucyB7XG4gIGNvbnN0IG9wdGlvbnM6IE9wdGlvbnMgPSB7XG4gICAgdXNlcm5hbWU6ICcnLFxuICAgIHBhc3N3b3JkUGFyYW1ldGVyOiAnJyxcbiAgICB0dGw6ICczMDAnLFxuICAgIHN0YWNrTmFtZXM6IFtdLFxuICAgIHpvbmVOYW1lczogW10sXG4gICAgcHJ1bmU6IGZhbHNlLFxuICAgIGZvcmNlUHJ1bmU6IGZhbHNlLFxuICAgIG1heFBydW5lOiBERUZBVUxUX01BWF9QUlVORSxcbiAgICBkcnlSdW46IGZhbHNlLFxuICB9XG5cbiAgLyoqXG4gICAqIEFueXRoaW5nIG5vdCBzdGFydGluZyB3aXRoIFwiLVwiIGluIHRoZSBmaXJzdCBwb3NpdGlvbiBpcyB0aGUgb2xkIHBvc2l0aW9uYWwgZm9ybTpcbiAgICogPHVzZXJuYW1lPiA8cGFzc3dvcmQtcGFyYW1ldGVyPiBbdHRsIFtzdGFjay4uLl1dLiBLZXB0IHdvcmtpbmcgc28gZXhpc3RpbmcgZGVwbG95IHNjcmlwdHMgYW5kXG4gICAqIENJIGpvYnMgZG8gbm90IGhhdmUgdG8gY2hhbmdlIGluIHRoZSBzYW1lIHJlbGVhc2UgdGhhdCBhZGRzIHBydW5pbmcuXG4gICAqL1xuICBpZiAoYXJndi5sZW5ndGggJiYgIWFyZ3ZbMF0uc3RhcnRzV2l0aCgnLScpKSB7XG4gICAgb3B0aW9ucy51c2VybmFtZSA9IGFyZ3ZbMF1cbiAgICBvcHRpb25zLnBhc3N3b3JkUGFyYW1ldGVyID0gYXJndlsxXSB8fCAnJ1xuICAgIC8qKlxuICAgICAqIE9wdGlvbnMgYXJlIHN0aWxsIGhvbm91cmVkIGFmdGVyIHRoZSBwb3NpdGlvbmFsIGFyZ3VtZW50cy4gVHJlYXRpbmcgYSB0cmFpbGluZyBcIi1uXCIgYXMgYVxuICAgICAqIHN0YWNrIG5hbWUgaW5zdGVhZCBpcyBob3cgYSBydW4gdGhlIGNhbGxlciBiZWxpZXZlZCB3YXMgYSByZWhlYXJzYWwgd3JpdGVzIGZvciByZWFsIOKAlCB3aGljaFxuICAgICAqIGlzIGV4YWN0bHkgd2hhdCBoYXBwZW5lZCB0aGUgZmlyc3QgdGltZSB0aGlzIHdhcyB0ZXN0ZWQuXG4gICAgICovXG4gICAgY29uc3QgcmVzdCA9IGFyZ3Yuc2xpY2UoMilcbiAgICBjb25zdCBmbGFnSW5kZXggPSByZXN0LmZpbmRJbmRleCgoYXJnKSA9PiBhcmcuc3RhcnRzV2l0aCgnLScpKVxuICAgIGNvbnN0IHBvc2l0aW9uYWwgPSBmbGFnSW5kZXggPT09IC0xID8gcmVzdCA6IHJlc3Quc2xpY2UoMCwgZmxhZ0luZGV4KVxuICAgIGlmIChwb3NpdGlvbmFsWzBdKSBvcHRpb25zLnR0bCA9IHBvc2l0aW9uYWxbMF1cbiAgICBvcHRpb25zLnN0YWNrTmFtZXMgPSBwb3NpdGlvbmFsLnNsaWNlKDEpXG4gICAgaWYgKGZsYWdJbmRleCAhPT0gLTEpIGFwcGx5RmxhZ3MocmVzdC5zbGljZShmbGFnSW5kZXgpLCBvcHRpb25zKVxuICAgIHJldHVybiBvcHRpb25zXG4gIH1cblxuICBhcHBseUZsYWdzKGFyZ3YsIG9wdGlvbnMpXG4gIHJldHVybiBvcHRpb25zXG59XG5cbmZ1bmN0aW9uIGFwcGx5RmxhZ3MoYXJndjogc3RyaW5nW10sIG9wdGlvbnM6IE9wdGlvbnMpOiB2b2lkIHtcbiAgY29uc3QgbmV4dCA9IChpbmRleDogbnVtYmVyLCBmbGFnOiBzdHJpbmcpOiBzdHJpbmcgPT4ge1xuICAgIGNvbnN0IHZhbHVlID0gYXJndltpbmRleCArIDFdXG4gICAgaWYgKHZhbHVlID09PSB1bmRlZmluZWQgfHwgdmFsdWUuc3RhcnRzV2l0aCgnLScpKSB0aHJvdyBuZXcgRXJyb3IoYE1pc3NpbmcgdmFsdWUgZm9yICR7ZmxhZ31gKVxuICAgIHJldHVybiB2YWx1ZVxuICB9XG5cbiAgZm9yIChsZXQgaSA9IDA7IGkgPCBhcmd2Lmxlbmd0aDsgaSsrKSB7XG4gICAgY29uc3QgYXJnID0gYXJndltpXVxuICAgIHN3aXRjaCAoYXJnKSB7XG4gICAgICBjYXNlICctdSc6XG4gICAgICBjYXNlICctLXVzZXJuYW1lJzpcbiAgICAgICAgb3B0aW9ucy51c2VybmFtZSA9IG5leHQoaSwgYXJnKVxuICAgICAgICBpKytcbiAgICAgICAgYnJlYWtcbiAgICAgIGNhc2UgJy1wJzpcbiAgICAgIGNhc2UgJy0tcGFzc3dvcmQtcGFyYW1ldGVyJzpcbiAgICAgICAgb3B0aW9ucy5wYXNzd29yZFBhcmFtZXRlciA9IG5leHQoaSwgYXJnKVxuICAgICAgICBpKytcbiAgICAgICAgYnJlYWtcbiAgICAgIGNhc2UgJy10JzpcbiAgICAgIGNhc2UgJy0tdHRsJzpcbiAgICAgICAgb3B0aW9ucy50dGwgPSBuZXh0KGksIGFyZylcbiAgICAgICAgaSsrXG4gICAgICAgIGJyZWFrXG4gICAgICBjYXNlICctcyc6XG4gICAgICBjYXNlICctLXN0YWNrJzpcbiAgICAgICAgb3B0aW9ucy5zdGFja05hbWVzLnB1c2gobmV4dChpLCBhcmcpKVxuICAgICAgICBpKytcbiAgICAgICAgYnJlYWtcbiAgICAgIGNhc2UgJy16JzpcbiAgICAgIGNhc2UgJy0tem9uZSc6XG4gICAgICAgIG9wdGlvbnMuem9uZU5hbWVzLnB1c2gobmV4dChpLCBhcmcpKVxuICAgICAgICBpKytcbiAgICAgICAgYnJlYWtcbiAgICAgIGNhc2UgJy0tcHJ1bmUnOlxuICAgICAgICBvcHRpb25zLnBydW5lID0gdHJ1ZVxuICAgICAgICBicmVha1xuICAgICAgY2FzZSAnLS1mb3JjZS1wcnVuZSc6XG4gICAgICAgIG9wdGlvbnMucHJ1bmUgPSB0cnVlXG4gICAgICAgIG9wdGlvbnMuZm9yY2VQcnVuZSA9IHRydWVcbiAgICAgICAgYnJlYWtcbiAgICAgIGNhc2UgJy0tbWF4LXBydW5lJzoge1xuICAgICAgICBjb25zdCByYXcgPSBuZXh0KGksIGFyZylcbiAgICAgICAgY29uc3QgcGFyc2VkID0gTnVtYmVyKHJhdylcbiAgICAgICAgLy8gTnVtYmVyKCdhYmMnKSBpcyBOYU4sIGFuZCBgb3JwaGFucy5sZW5ndGggPiBOYU5gIGlzIGZhbHNlIOKAlCBhbiB1bnZhbGlkYXRlZCB2YWx1ZSBoZXJlXG4gICAgICAgIC8vIHdvdWxkIHF1aWV0bHkgcmVtb3ZlIHRoZSBjYXAgcmF0aGVyIHRoYW4gdGlnaHRlbiBpdC5cbiAgICAgICAgaWYgKCFOdW1iZXIuaXNJbnRlZ2VyKHBhcnNlZCkgfHwgcGFyc2VkIDwgMCkgdGhyb3cgbmV3IEVycm9yKGAtLW1heC1wcnVuZSBuZWVkcyBhIG5vbi1uZWdhdGl2ZSBpbnRlZ2VyLCBnb3Q6ICR7cmF3fWApXG4gICAgICAgIG9wdGlvbnMubWF4UHJ1bmUgPSBwYXJzZWRcbiAgICAgICAgaSsrXG4gICAgICAgIGJyZWFrXG4gICAgICB9XG4gICAgICBjYXNlICctbic6XG4gICAgICBjYXNlICctLWRyeS1ydW4nOlxuICAgICAgICBvcHRpb25zLmRyeVJ1biA9IHRydWVcbiAgICAgICAgYnJlYWtcbiAgICAgIGNhc2UgJy1oJzpcbiAgICAgIGNhc2UgJy0taGVscCc6XG4gICAgICAgIGNvbnNvbGUubG9nKFVTQUdFKVxuICAgICAgICBwcm9jZXNzLmV4aXQoMClcbiAgICAgICAgYnJlYWtcbiAgICAgIGNhc2UgJy1WJzpcbiAgICAgIGNhc2UgJy0tdmVyc2lvbic6XG4gICAgICAgIGNvbnNvbGUubG9nKHJlcXVpcmUoJy4uL3BhY2thZ2UuanNvbicpLnZlcnNpb24pXG4gICAgICAgIHByb2Nlc3MuZXhpdCgwKVxuICAgICAgICBicmVha1xuICAgICAgZGVmYXVsdDpcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKGBVbmtub3duIG9wdGlvbjogJHthcmd9YClcbiAgICB9XG4gIH1cbn1cblxuYXN5bmMgZnVuY3Rpb24gY2xvdWRuc1Jlc3RDYWxsKFxuICBjbG91ZG5zVXNlcm5hbWU6IHN0cmluZyxcbiAgY2xvdWRuc1Bhc3N3b3JkOiBzdHJpbmcsXG4gIG1ldGhvZDogc3RyaW5nLFxuICByZWxhdGl2ZVVybDogc3RyaW5nLFxuICBxdWVyeU9wdGlvbnM6IGFueVxuKTogUHJvbWlzZTxDbG91ZG5zUmVzdENhbGxSZXNwb25zZT4ge1xuICBjb25zdCBmdWxsVXJsID1cbiAgICAnaHR0cHM6Ly9hcGkuY2xvdWRucy5uZXQnICtcbiAgICByZWxhdGl2ZVVybCArXG4gICAgJz8nICtcbiAgICBxdWVyeXN0cmluZy5zdHJpbmdpZnkoXG4gICAgICBPYmplY3QuYXNzaWduKFxuICAgICAgICB7XG4gICAgICAgICAgJ3N1Yi1hdXRoLXVzZXInOiBjbG91ZG5zVXNlcm5hbWUsXG4gICAgICAgICAgJ2F1dGgtcGFzc3dvcmQnOiBjbG91ZG5zUGFzc3dvcmQsXG4gICAgICAgIH0sXG4gICAgICAgIHF1ZXJ5T3B0aW9ucyB8fCB7fVxuICAgICAgKVxuICAgIClcblxuICBjb25zdCByZXNwb25zZSA9IGF3YWl0IGZldGNoKGZ1bGxVcmwsIHtcbiAgICBtZXRob2Q6IG1ldGhvZCxcbiAgICBoZWFkZXJzOiB7XG4gICAgICAnQ29udGVudC1UeXBlJzogJ2FwcGxpY2F0aW9uL2pzb24nLFxuICAgICAgQWNjZXB0OiAnYXBwbGljYXRpb24vanNvbicsXG4gICAgfSxcbiAgfSlcbiAgaWYgKCFyZXNwb25zZS5vaykge1xuICAgIGNvbnN0IGVycm9yVGV4dCA9IGF3YWl0IHJlc3BvbnNlLnRleHQoKVxuICAgIGNvbnNvbGUuZXJyb3IoJ0hUVFAgRXJyb3InLCByZXNwb25zZS5zdGF0dXMsIHJlc3BvbnNlLnN0YXR1c1RleHQsIGVycm9yVGV4dClcbiAgICB0aHJvdyBuZXcgRXJyb3IoZXJyb3JUZXh0KVxuICB9XG4gIHJldHVybiAoYXdhaXQgcmVzcG9uc2UuanNvbigpKSBhcyBDbG91ZG5zUmVzdENhbGxSZXNwb25zZVxufVxuXG4vKipcbiAqIENsb3VETlMgcmVwb3J0cyBmYWlsdXJlcyBpbiB0aGUgYm9keSB3aXRoIEhUVFAgMjAwLCBzbyBhIGNhbGwgaXMgb25seSBzdWNjZXNzZnVsIGlmIGl0IHNheXMgc28uXG4gKlxuICogVHJlYXRpbmcgXCJub3QgdGhlIHN0cmluZyBGYWlsZWRcIiBhcyBzdWNjZXNzIGlzIGhvdyBhIHJlamVjdGVkIHdyaXRlIGdldHMgcmVwb3J0ZWQgYXMgZG9uZSDigJRcbiAqIGNoZWNrZWQgcG9zaXRpdmVseSBoZXJlIGluc3RlYWQuXG4gKi9cbmZ1bmN0aW9uIGFzc2VydFN1Y2Nlc3MocmVzdWx0OiBhbnksIHdoYXQ6IHN0cmluZyk6IHZvaWQge1xuICBjb25zdCBzdGF0dXMgPSByZXN1bHQ/LnN0YXR1c1xuICBpZiAoc3RhdHVzID09PSAnU3VjY2VzcycgfHwgc3RhdHVzID09PSAxIHx8IHN0YXR1cyA9PT0gJzEnKSByZXR1cm5cbiAgdGhyb3cgbmV3IEVycm9yKGAke3doYXR9IGZhaWxlZDogJHtyZXN1bHQ/LnN0YXR1c0Rlc2NyaXB0aW9uIHx8IHJlc3VsdD8uc3RhdHVzTWVzc2FnZSB8fCBKU09OLnN0cmluZ2lmeShyZXN1bHQpfWApXG59XG5cbi8qKlxuICogVGhlIENsb3VETlMgem9uZSBhIHJlY29yZCBuYW1lIGJlbG9uZ3MgdG8sIGFuZCBpdHMgaG9zdCBuYW1lIHdpdGhpbiB0aGF0IHpvbmUuXG4gKlxuICogVGhlIG1vc3Qgc3BlY2lmaWMgem9uZSB0aGUgYWNjb3VudCBob2xkcyB3aW5zLCB0aGUgd2F5IEROUyBkZWxlZ2F0aW9uIGRvZXM6IHdpdGggYm90aCBleGFtcGxlLm9yZ1xuICogYW5kIGEgZGVsZWdhdGVkIGRldi5leGFtcGxlLm9yZywgd3d3LmRldi5leGFtcGxlLm9yZyBnb2VzIGludG8gZGV2LmV4YW1wbGUub3JnLCBiZWNhdXNlIGEgcmVjb3JkXG4gKiB3cml0dGVuIGludG8gZXhhbXBsZS5vcmcgdW5kZXIgdGhhdCBuYW1lIGlzIG5ldmVyIHNlcnZlZCBvbmNlIHRoZSBzdWJkb21haW4gaXMgZGVsZWdhdGVkLiBDaGVja2VkXG4gKiBmcm9tIHRoZSBmdWxsIG5hbWUgZG93biB0byB0d28gbGFiZWxzLCBzbyBhIG5hbWUgdGhhdCBpcyBpdHNlbGYgYSB6b25lIGdldHMgdGhlIGFwZXggKGVtcHR5IGhvc3QpLlxuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gYXV0b0RldGVjdENsb3VkbnNIb3N0QW5kWm9uZShjbG91ZG5zVXNlcm5hbWU6IHN0cmluZywgY2xvdWRuc1Bhc3N3b3JkOiBzdHJpbmcsIG5hbWU6IHN0cmluZywgem9uZUNhY2hlOiBhbnkpIHtcbiAgY29uc3QgbmFtZVBhcnRzID0gbmFtZS5zcGxpdCgnLicpXG4gIGZvciAobGV0IHpvbmVMYWJlbHMgPSBuYW1lUGFydHMubGVuZ3RoOyB6b25lTGFiZWxzID49IDI7IHpvbmVMYWJlbHMtLSkge1xuICAgIGNvbnN0IHpvbmVOYW1lID0gbmFtZVBhcnRzLnNsaWNlKG5hbWVQYXJ0cy5sZW5ndGggLSB6b25lTGFiZWxzKS5qb2luKCcuJylcbiAgICBjb25zdCB6b25lUmVzcG9uc2UgPVxuICAgICAgem9uZUNhY2hlW3pvbmVOYW1lXSB8fFxuICAgICAgKGF3YWl0IGNsb3VkbnNSZXN0Q2FsbChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgJ0dFVCcsICcvZG5zL2dldC16b25lLWluZm8uanNvbicsIHtcbiAgICAgICAgJ2RvbWFpbi1uYW1lJzogem9uZU5hbWUsXG4gICAgICB9KSlcbiAgICB6b25lQ2FjaGVbem9uZU5hbWVdID0gem9uZVJlc3BvbnNlXG4gICAgaWYgKHpvbmVSZXNwb25zZS5zdGF0dXMgPT09ICcxJykge1xuICAgICAgcmV0dXJuIHtcbiAgICAgICAgaG9zdE5hbWU6IG5hbWVQYXJ0cy5zbGljZSgwLCBuYW1lUGFydHMubGVuZ3RoIC0gem9uZUxhYmVscykuam9pbignLicpLFxuICAgICAgICB6b25lTmFtZTogem9uZU5hbWUsXG4gICAgICB9XG4gICAgfVxuICB9XG4gIHRocm93IG5ldyBFcnJvcignWm9uZSBOb3QgRm91bmQ6ICcgKyBuYW1lKVxufVxuXG4vKipcbiAqIEV2ZXJ5IHJlY29yZCBpbiBhIHpvbmUsIG5vdGVzIGluY2x1ZGVkLiBBbHNvIHRoZSBiYXNpcyBmb3IgZmluZGluZyBvcnBoYW5zLlxuICpcbiAqIENhY2hlZCBwZXIgcnVuOiBsb29raW5nIGEgcmVjb3JkIHVwIGFuZCB0aGVuIHZlcmlmeWluZyBpdCB1c2VkIHRvIGNvc3QgdHdvIHdob2xlLXpvbmUgY2FsbHMgZWFjaCxcbiAqIHNvIHR3ZW50eSBleHBvcnRzIG1lYW50IGZvcnR5IGxpc3RpbmdzIGFnYWluc3QgYW4gQVBJIHRoYXQgcmF0ZSBsaW1pdHMuIEFueSB3cml0ZSBpbnZhbGlkYXRlcyB0aGVcbiAqIHpvbmUsIGFuZCB2ZXJpZmljYXRpb24gYWx3YXlzIHJlYWRzIGZyZXNoLCBzbyBhIGNhY2hlZCBsaXN0aW5nIGlzIG5ldmVyIHVzZWQgdG8ganVkZ2Ugc29tZXRoaW5nXG4gKiB0aGF0IGhhcyBqdXN0IGNoYW5nZWQuXG4gKi9cbmNvbnN0IHpvbmVSZWNvcmRzQ2FjaGUgPSBuZXcgTWFwPHN0cmluZywgQ2xvdWRuc1JlY29yZFtdPigpXG5cbmFzeW5jIGZ1bmN0aW9uIGxpc3Rab25lUmVjb3JkcyhjbG91ZG5zVXNlcm5hbWU6IHN0cmluZywgY2xvdWRuc1Bhc3N3b3JkOiBzdHJpbmcsIHpvbmVOYW1lOiBzdHJpbmcsIGZyZXNoID0gZmFsc2UpOiBQcm9taXNlPENsb3VkbnNSZWNvcmRbXT4ge1xuICBpZiAoIWZyZXNoKSB7XG4gICAgY29uc3QgY2FjaGVkID0gem9uZVJlY29yZHNDYWNoZS5nZXQoem9uZU5hbWUpXG4gICAgaWYgKGNhY2hlZCkgcmV0dXJuIGNhY2hlZFxuICB9XG4gIGNvbnN0IHJlc3BvbnNlID0gYXdhaXQgY2xvdWRuc1Jlc3RDYWxsKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCAnR0VUJywgJy9kbnMvcmVjb3Jkcy5qc29uJywge1xuICAgICdkb21haW4tbmFtZSc6IHpvbmVOYW1lLFxuICAgICdpbmNsdWRlLW5vdGVzJzogJzEnLFxuICB9KVxuICAvLyBBbiBlbXB0eSB6b25lIGNvbWVzIGJhY2sgYXMgYW4gZW1wdHkgYXJyYXkgcmF0aGVyIHRoYW4gYW4gZW1wdHkgb2JqZWN0LlxuICBjb25zdCByZWNvcmRzID0gIXJlc3BvbnNlIHx8IEFycmF5LmlzQXJyYXkocmVzcG9uc2UpID8gW10gOiAoT2JqZWN0LnZhbHVlcyhyZXNwb25zZSkgYXMgQ2xvdWRuc1JlY29yZFtdKVxuICB6b25lUmVjb3Jkc0NhY2hlLnNldCh6b25lTmFtZSwgcmVjb3JkcylcbiAgcmV0dXJuIHJlY29yZHNcbn1cblxuZnVuY3Rpb24gb3duZXJzaGlwTm90ZShzdGFja05hbWU6IHN0cmluZywgZXhwb3J0TmFtZTogc3RyaW5nKTogc3RyaW5nIHtcbiAgcmV0dXJuIGAke05PVEVfTUFSS0VSfSBzdGFjaz0ke3N0YWNrTmFtZX0gZXhwb3J0PSR7ZXhwb3J0TmFtZX1gXG59XG5cbi8qKiBUaGUgc3RhY2sgbmFtZWQgaW4gYSByZWNvcmQncyBub3RlLCBvciB1bmRlZmluZWQgd2hlbiB0aGUgcmVjb3JkIGlzIG5vdCBvdXJzLiAqL1xuZnVuY3Rpb24gbm90ZVN0YWNrTmFtZShyZWNvcmQ6IENsb3VkbnNSZWNvcmQpOiBzdHJpbmcgfCB1bmRlZmluZWQge1xuICBpZiAoIXJlY29yZC5ub3RlIHx8IHJlY29yZC5ub3RlLmluZGV4T2YoTk9URV9NQVJLRVIpID09PSAtMSkgcmV0dXJuIHVuZGVmaW5lZFxuICBjb25zdCBtYXRjaCA9IC9zdGFjaz0oXFxTKykvLmV4ZWMocmVjb3JkLm5vdGUpXG4gIHJldHVybiBtYXRjaCA/IG1hdGNoWzFdIDogJydcbn1cblxuYXN5bmMgZnVuY3Rpb24gc2V0UmVjb3JkTm90ZShcbiAgY2xvdWRuc1VzZXJuYW1lOiBzdHJpbmcsXG4gIGNsb3VkbnNQYXNzd29yZDogc3RyaW5nLFxuICB6b25lTmFtZTogc3RyaW5nLFxuICByZWNvcmRJZDogc3RyaW5nLFxuICBub3RlOiBzdHJpbmcsXG4gIGRyeVJ1bjogYm9vbGVhblxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGlmIChkcnlSdW4pIHJldHVyblxuICBjb25zdCByZXN1bHQgPSBhd2FpdCBjbG91ZG5zUmVzdENhbGwoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsICdQT1NUJywgJy9kbnMvc2V0LXJlY29yZC1ub3RlLmpzb24nLCB7XG4gICAgJ2RvbWFpbi1uYW1lJzogem9uZU5hbWUsXG4gICAgJ3JlY29yZC1pZCc6IHJlY29yZElkLFxuICAgIG5vdGU6IG5vdGUsXG4gIH0pXG4gIGFzc2VydFN1Y2Nlc3MocmVzdWx0LCAnU2V0IHJlY29yZCBub3RlJylcbiAgem9uZVJlY29yZHNDYWNoZS5kZWxldGUoem9uZU5hbWUpXG59XG5cbi8qKiBBbiBleHBvcnQgdGhpcyBydW4gd29uJ3Qgd3JpdGUsIGZvciBhIHJlYXNvbiBhIHBlcnNvbiBoYXMgdG8gcmVzb2x2ZS4gT3RoZXIgZXhwb3J0cyBzdGlsbCBzeW5jLiAqL1xuZXhwb3J0IGNsYXNzIFJlZnVzZWRFcnJvciBleHRlbmRzIEVycm9yIHt9XG5cbi8qKiBXaGF0IG9uZSBleHBvcnQgbmVlZHMgZG9uZSB0byBpdHMgcmVjb3JkLiAqL1xuZXhwb3J0IHR5cGUgUmVjb3JkQWN0aW9uID1cbiAgfCB7IGtpbmQ6ICdvaycgfCAnYWRvcHQnIHwgJ3VwZGF0ZSc7IGV4aXN0aW5nOiBDbG91ZG5zUmVjb3JkIH1cbiAgfCB7IGtpbmQ6ICdjcmVhdGUnIH1cbiAgfCB7IGtpbmQ6ICdyZXBsYWNlJzsgcmVwbGFjZWQ6IENsb3VkbnNSZWNvcmRbXSB9XG4gIHwgeyBraW5kOiAncmVmdXNlJzsgcmVhc29uOiBzdHJpbmcgfVxuXG4vKiogVGhlIGtleSBhbiBleHBvcnQgY2xhaW1zIGEgcmVjb3JkIHVuZGVyLCBpbiBwcnVuZSdzIGFuZCByZXBsYWNlJ3Mgc2Vuc2UuICovXG5leHBvcnQgZnVuY3Rpb24gcmVjb3JkS2V5KHpvbmVOYW1lOiBzdHJpbmcsIGhvc3ROYW1lOiBzdHJpbmcsIHR5cGU6IHN0cmluZyk6IHN0cmluZyB7XG4gIHJldHVybiBgJHt6b25lTmFtZX18JHtob3N0TmFtZX18JHt0eXBlfWBcbn1cblxuLyoqXG4gKiBXaGV0aGVyIHR3byByZWNvcmQgdHlwZXMgY2FuJ3Qgc2hhcmUgYSBob3N0LiBBIENOQU1FIGNhbiBoYXZlIG5vdGhpbmcgYmVzaWRlIGl0LCBzbyBpdCBjb2xsaWRlc1xuICogd2l0aCBldmVyeSBvdGhlciB0eXBlLCBhbmQgZXZlcnkgb3RoZXIgdHlwZSBjb2xsaWRlcyB3aXRoIGEgQ05BTUUuIENsb3VETlMgcmVmdXNlcyB0byBhZGQgYSByZWNvcmRcbiAqIHRoYXQgY29sbGlkZXMgKFwiVGhlIEFMSUFTIHJlY29yZCBmb3IgLi4uIGlzIGNvbGxpZGluZyB3aXRoIHRoZSBuZXcgb25lIHlvdSBhcmUgdHJ5aW5nIHRvIGFkZFwiKS5cbiAqL1xuZnVuY3Rpb24gdHlwZXNDb2xsaWRlKGE6IHN0cmluZywgYjogc3RyaW5nKTogYm9vbGVhbiB7XG4gIHJldHVybiBhICE9PSBiICYmIChhID09PSAnQ05BTUUnIHx8IGIgPT09ICdDTkFNRScpXG59XG5cbi8qKlxuICogRGVjaWRlcyB3aGF0IGFuIGV4cG9ydCBuZWVkcywgZnJvbSB0aGUgem9uZSdzIHJlY29yZHMgYXMgdGhleSBhcmUgbm93LiBQdXJlLCBzbyBpdCBjYW4gYmUgdGVzdGVkXG4gKiB3aXRob3V0IENsb3VETlMuXG4gKlxuICogYHdhbnRlZGAgaG9sZHMgdGhlIHJlY29yZCBrZXlzIGV2ZXJ5IGV4cG9ydCBpbiB0aGlzIHJ1biBjbGFpbXMuIEEgcmVjb3JkIG9mIGFub3RoZXIgdHlwZSBhdCB0aGVcbiAqIHNhbWUgaG9zdCBpcyByZXBsYWNlZCBvbmx5IHdoZW4gdGhpcyB0b29sIHdyb3RlIGl0IChpdHMgbm90ZSkgYW5kIG5vIGV4cG9ydCBzdGlsbCBjbGFpbXMgaXQ6IHRoYXRcbiAqIGlzIGFuIGV4cG9ydCB0aGF0IGNoYW5nZWQgdHlwZSwgc3VjaCBhcyBBTElBUyB0byBDTkFNRS4gQSByZWNvcmQgYWRkZWQgYnkgaGFuZCwgb3Igb25lIGFub3RoZXJcbiAqIGV4cG9ydCBzdGlsbCB3YW50cywgaXMgbmV2ZXIgdG91Y2hlZDsgdGhlIGV4cG9ydCBpcyByZWZ1c2VkIGluc3RlYWQsIHNvIGEgcGVyc29uIGNhbiBzb3J0IGl0IG91dC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHBsYW5SZWNvcmQocmVjb3JkczogQ2xvdWRuc1JlY29yZFtdLCBkZXNpcmVkOiBEZXNpcmVkUmVjb3JkLCB0dGxWYWx1ZTogc3RyaW5nLCB3YW50ZWQ6IFNldDxzdHJpbmc+KTogUmVjb3JkQWN0aW9uIHtcbiAgY29uc3QgeyB6b25lTmFtZSwgaG9zdE5hbWUsIHR5cGUsIHZhbHVlIH0gPSBkZXNpcmVkXG4gIGNvbnN0IG5hbWUgPSBob3N0TmFtZSA/IGAke2hvc3ROYW1lfS4ke3pvbmVOYW1lfWAgOiB6b25lTmFtZVxuXG4gIGlmICh0eXBlID09PSAnQ05BTUUnICYmICFob3N0TmFtZSkge1xuICAgIHJldHVybiB7IGtpbmQ6ICdyZWZ1c2UnLCByZWFzb246IGAke25hbWV9IGlzIHRoZSB6b25lIGFwZXgsIHdoZXJlIGEgQ05BTUUgY2FuJ3QgZ28gKHRoZSBhcGV4IGhhcyBTT0EgYW5kIE5TIHJlY29yZHMpOyBleHBvcnQgYW4gQUxJQVMgdGhlcmVgIH1cbiAgfVxuXG4gIC8qKlxuICAgKiBNYXRjaCBvbiBob3N0IGFuZCB0eXBlIGFjcm9zcyB0aGUgd2hvbGUgem9uZSByYXRoZXIgdGhhbiB0cnVzdGluZyBhIGZpbHRlcmVkIHF1ZXJ5J3MgZmlyc3RcbiAgICogZW50cnkuIFRha2luZyB3aGljaGV2ZXIgcmVjb3JkIGhhcHBlbmVkIHRvIGNvbWUgYmFjayBmaXJzdCBtZWFudCB0aGF0IGEgaG9zdCB3aXRoIG1vcmUgdGhhbiBvbmVcbiAgICogcmVjb3JkIG9mIGEgdHlwZSBoYWQgb25lIG9mIHRoZW0gdXBkYXRlZCBhdCByYW5kb20gd2hpbGUgdGhlIG90aGVyIGtlcHQgc2VydmluZyB0cmFmZmljLlxuICAgKi9cbiAgY29uc3QgbWF0Y2hpbmcgPSByZWNvcmRzLmZpbHRlcigocmVjb3JkKSA9PiByZWNvcmQuaG9zdCA9PT0gaG9zdE5hbWUgJiYgcmVjb3JkLnR5cGUgPT09IHR5cGUpXG4gIGlmIChtYXRjaGluZy5sZW5ndGggPiAxKSB7XG4gICAgY29uc29sZS53YXJuKCdXQVJOJywgbmFtZSwgdHlwZSwgJ2hhcycsIG1hdGNoaW5nLmxlbmd0aCwgJ3JlY29yZHM7IHVwZGF0aW5nIHRoZSBmaXJzdCBhbmQgbGVhdmluZyB0aGUgcmVzdCcpXG4gIH1cbiAgY29uc3QgZXhpc3RpbmcgPSBtYXRjaGluZ1swXVxuICBpZiAoZXhpc3RpbmcpIHtcbiAgICBpZiAoZXhpc3RpbmcucmVjb3JkID09PSB2YWx1ZSAmJiBTdHJpbmcoZXhpc3RpbmcudHRsKSA9PT0gU3RyaW5nKHR0bFZhbHVlKSAmJiBzYW1lUHJpb3JpdHkoZXhpc3RpbmcsIGRlc2lyZWQpKSB7XG4gICAgICAvLyBBZG9wdHMgcmVjb3JkcyBjcmVhdGVkIGJlZm9yZSBvd25lcnNoaXAgbm90ZXMgZXhpc3RlZCwgYW5kIHJlcGFpcnMgYSBub3RlIHRoYXQgZHJpZnRlZC5cbiAgICAgIHJldHVybiB7IGtpbmQ6IGV4aXN0aW5nLm5vdGUgPT09IG93bmVyc2hpcE5vdGUoZGVzaXJlZC5zdGFja05hbWUsIGRlc2lyZWQuZXhwb3J0TmFtZSkgPyAnb2snIDogJ2Fkb3B0JywgZXhpc3RpbmcgfVxuICAgIH1cbiAgICByZXR1cm4geyBraW5kOiAndXBkYXRlJywgZXhpc3RpbmcgfVxuICB9XG5cbiAgY29uc3QgY29sbGlkaW5nID0gcmVjb3Jkcy5maWx0ZXIoKHJlY29yZCkgPT4gcmVjb3JkLmhvc3QgPT09IGhvc3ROYW1lICYmIHR5cGVzQ29sbGlkZShyZWNvcmQudHlwZSwgdHlwZSkpXG4gIGlmICghY29sbGlkaW5nLmxlbmd0aCkgcmV0dXJuIHsga2luZDogJ2NyZWF0ZScgfVxuXG4gIGNvbnN0IGJ5SGFuZCA9IGNvbGxpZGluZy5maWx0ZXIoKHJlY29yZCkgPT4gbm90ZVN0YWNrTmFtZShyZWNvcmQpID09PSB1bmRlZmluZWQpXG4gIGlmIChieUhhbmQubGVuZ3RoKSB7XG4gICAgcmV0dXJuIHtcbiAgICAgIGtpbmQ6ICdyZWZ1c2UnLFxuICAgICAgcmVhc29uOiBgJHtuYW1lfSBoYXMgJHtkZXNjcmliZShieUhhbmQpfSB3aXRob3V0IHRoaXMgdG9vbCdzIG5vdGUsIHNvIGl0IHdhcyBhZGRlZCBieSBoYW5kOyByZW1vdmUgaXQgYnkgaGFuZCB0byBsZXQgdGhlICR7dHlwZX0gaW5gLFxuICAgIH1cbiAgfVxuICBjb25zdCBzdGlsbFdhbnRlZCA9IGNvbGxpZGluZy5maWx0ZXIoKHJlY29yZCkgPT4gd2FudGVkLmhhcyhyZWNvcmRLZXkoem9uZU5hbWUsIHJlY29yZC5ob3N0LCByZWNvcmQudHlwZSkpKVxuICBpZiAoc3RpbGxXYW50ZWQubGVuZ3RoKSB7XG4gICAgcmV0dXJuIHsga2luZDogJ3JlZnVzZScsIHJlYXNvbjogYCR7bmFtZX0gJHt0eXBlfSBjb2xsaWRlcyB3aXRoICR7ZGVzY3JpYmUoc3RpbGxXYW50ZWQpfSwgd2hpY2ggYW5vdGhlciBleHBvcnQgc3RpbGwgY2xhaW1zYCB9XG4gIH1cbiAgcmV0dXJuIHsga2luZDogJ3JlcGxhY2UnLCByZXBsYWNlZDogY29sbGlkaW5nIH1cbn1cblxuZnVuY3Rpb24gZGVzY3JpYmUocmVjb3JkczogQ2xvdWRuc1JlY29yZFtdKTogc3RyaW5nIHtcbiAgcmV0dXJuIHJlY29yZHMubWFwKChyZWNvcmQpID0+IGAke3JlY29yZC50eXBlfSAke3JlY29yZC5yZWNvcmR9YCkuam9pbignLCAnKVxufVxuXG4vKiogV3JpdGVzIHdoYXQgcGxhblJlY29yZCBkZWNpZGVkLiBUaHJvd3Mgd2hlbiB0aGUgZXhwb3J0IGlzIHJlZnVzZWQgb3IgYSB3cml0ZSBmYWlscy4gKi9cbmFzeW5jIGZ1bmN0aW9uIGNyZWF0ZU9yVXBkYXRlQ2xvdWRuc1Jlc291cmNlKFxuICBjbG91ZG5zVXNlcm5hbWU6IHN0cmluZyxcbiAgY2xvdWRuc1Bhc3N3b3JkOiBzdHJpbmcsXG4gIGRlc2lyZWQ6IERlc2lyZWRSZWNvcmQsXG4gIHR0bFZhbHVlOiBzdHJpbmcsXG4gIHdhbnRlZDogU2V0PHN0cmluZz4sXG4gIGRyeVJ1bjogYm9vbGVhblxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHsgem9uZU5hbWUsIGhvc3ROYW1lLCB0eXBlLCB2YWx1ZSB9ID0gZGVzaXJlZFxuICBjb25zdCBuYW1lID0gaG9zdE5hbWUgPyBgJHtob3N0TmFtZX0uJHt6b25lTmFtZX1gIDogem9uZU5hbWVcbiAgY29uc3Qgbm90ZSA9IG93bmVyc2hpcE5vdGUoZGVzaXJlZC5zdGFja05hbWUsIGRlc2lyZWQuZXhwb3J0TmFtZSlcbiAgY29uc3QgcmVjb3JkcyA9IGF3YWl0IGxpc3Rab25lUmVjb3JkcyhjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgem9uZU5hbWUpXG4gIGNvbnN0IGFjdGlvbiA9IHBsYW5SZWNvcmQocmVjb3JkcywgZGVzaXJlZCwgdHRsVmFsdWUsIHdhbnRlZClcblxuICBzd2l0Y2ggKGFjdGlvbi5raW5kKSB7XG4gICAgY2FzZSAncmVmdXNlJzpcbiAgICAgIGNvbnNvbGUubG9nKCdSRUZVU0UnLCBuYW1lLCB0eXBlLCB2YWx1ZSwgJ1pPTkUnLCB6b25lTmFtZSwgJ0hPU1QnLCBob3N0TmFtZSlcbiAgICAgIHRocm93IG5ldyBSZWZ1c2VkRXJyb3IoYWN0aW9uLnJlYXNvbilcblxuICAgIGNhc2UgJ29rJzpcbiAgICAgIGNvbnNvbGUubG9nKCdPSycsIG5hbWUsIHR5cGUsIHR0bFZhbHVlLCB2YWx1ZSwgJ1pPTkUnLCB6b25lTmFtZSwgJ0hPU1QnLCBob3N0TmFtZSlcbiAgICAgIHJldHVyblxuXG4gICAgY2FzZSAnYWRvcHQnOlxuICAgICAgY29uc29sZS5sb2coJ0FET1BUJywgbmFtZSwgdHlwZSwgdHRsVmFsdWUsIHZhbHVlLCAnWk9ORScsIHpvbmVOYW1lLCAnSE9TVCcsIGhvc3ROYW1lKVxuICAgICAgYXdhaXQgc2V0UmVjb3JkTm90ZShjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgem9uZU5hbWUsIGFjdGlvbi5leGlzdGluZy5pZCwgbm90ZSwgZHJ5UnVuKVxuICAgICAgcmV0dXJuXG5cbiAgICBjYXNlICd1cGRhdGUnOiB7XG4gICAgICBjb25zb2xlLmxvZygnVVBEQVRFJywgbmFtZSwgdHlwZSwgdHRsVmFsdWUsIHZhbHVlLCAnWk9ORScsIHpvbmVOYW1lLCAnSE9TVCcsIGhvc3ROYW1lKVxuICAgICAgaWYgKGRyeVJ1bikgcmV0dXJuXG4gICAgICAvLyBtb2QtcmVjb3JkIGNoYW5nZXMgdGhlIHZhbHVlLCBUVEwgYW5kIHByaW9yaXR5IG9ubHk6IGdpdmVuIGFub3RoZXIgcmVjb3JkLXR5cGUsIGl0IGFuc3dlcnNcbiAgICAgIC8vIFN1Y2Nlc3MgYW5kIGtlZXBzIHRoZSBvbGQgdHlwZS4gQSB0eXBlIGNoYW5nZSBpcyBhIHJlcGxhY2UuXG4gICAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBjbG91ZG5zUmVzdENhbGwoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsICdQT1NUJywgJy9kbnMvbW9kLXJlY29yZC5qc29uJywge1xuICAgICAgICAnZG9tYWluLW5hbWUnOiB6b25lTmFtZSxcbiAgICAgICAgJ3JlY29yZC1pZCc6IGFjdGlvbi5leGlzdGluZy5pZCxcbiAgICAgICAgaG9zdDogaG9zdE5hbWUsXG4gICAgICAgICdyZWNvcmQtdHlwZSc6IHR5cGUsXG4gICAgICAgIHJlY29yZDogdmFsdWUsXG4gICAgICAgIHR0bDogdHRsVmFsdWUsXG4gICAgICAgIC4uLihkZXNpcmVkLnByaW9yaXR5ICE9PSB1bmRlZmluZWQgPyB7IHByaW9yaXR5OiBkZXNpcmVkLnByaW9yaXR5IH0gOiB7fSksXG4gICAgICB9KVxuICAgICAgYXNzZXJ0U3VjY2VzcyhyZXN1bHQsICdNb2RpZnkgcmVjb3JkJylcbiAgICAgIGF3YWl0IHNldFJlY29yZE5vdGUoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsIHpvbmVOYW1lLCBhY3Rpb24uZXhpc3RpbmcuaWQsIG5vdGUsIGRyeVJ1bilcbiAgICAgIGF3YWl0IHZlcmlmeVJlY29yZChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgZGVzaXJlZCwgdHRsVmFsdWUpXG4gICAgICByZXR1cm5cbiAgICB9XG5cbiAgICBjYXNlICdjcmVhdGUnOlxuICAgICAgY29uc29sZS5sb2coJ0NSRUFURScsIG5hbWUsIHR5cGUsIHR0bFZhbHVlLCB2YWx1ZSwgJ1pPTkUnLCB6b25lTmFtZSwgJ0hPU1QnLCBob3N0TmFtZSlcbiAgICAgIGlmIChkcnlSdW4pIHJldHVyblxuICAgICAgYXdhaXQgYWRkUmVjb3JkKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCBkZXNpcmVkLCB0dGxWYWx1ZSwgbm90ZSlcbiAgICAgIGF3YWl0IHZlcmlmeVJlY29yZChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgZGVzaXJlZCwgdHRsVmFsdWUpXG4gICAgICByZXR1cm5cblxuICAgIGNhc2UgJ3JlcGxhY2UnOlxuICAgICAgY29uc29sZS5sb2coJ1JFUExBQ0UnLCBuYW1lLCBkZXNjcmliZShhY3Rpb24ucmVwbGFjZWQpLCAnLT4nLCB0eXBlLCB0dGxWYWx1ZSwgdmFsdWUsICdaT05FJywgem9uZU5hbWUsICdIT1NUJywgaG9zdE5hbWUpXG4gICAgICBpZiAoZHJ5UnVuKSByZXR1cm5cbiAgICAgIGF3YWl0IHJlcGxhY2VSZWNvcmRzKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCBkZXNpcmVkLCB0dGxWYWx1ZSwgbm90ZSwgYWN0aW9uLnJlcGxhY2VkKVxuICAgICAgcmV0dXJuXG4gIH1cbn1cblxuLyoqXG4gKiBXcml0ZXMgZXZlcnkgZXhwb3J0J3MgcmVjb3JkLiBBIHJlZnVzZWQgZXhwb3J0IChhIENOQU1FIGF0IGFuIGFwZXgsIG9yIG9uZSBibG9ja2VkIGJ5IGEgcmVjb3JkXG4gKiBhZGRlZCBieSBoYW5kKSBkb2Vzbid0IHN0b3AgdGhlIG90aGVycywgd2hpY2ggc3RpbGwgc3luYzsgdGhlIHJ1biBmYWlscyBhdCB0aGUgZW5kLCBiZWZvcmVcbiAqIHBydW5pbmcsIHNvIHRoZSBkZXBsb3kgc2hvd3MgaXQuIEFueSBvdGhlciBlcnJvciBzdG9wcyB0aGUgcnVuIGF0IG9uY2UsIGFzIGJlZm9yZS5cbiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIHN5bmNSZWNvcmRzKFxuICBjbG91ZG5zVXNlcm5hbWU6IHN0cmluZyxcbiAgY2xvdWRuc1Bhc3N3b3JkOiBzdHJpbmcsXG4gIGRlc2lyZWQ6IERlc2lyZWRSZWNvcmRbXSxcbiAgdHRsVmFsdWU6IHN0cmluZyxcbiAgZHJ5UnVuOiBib29sZWFuLFxuICBwcnVuZSA9IGZhbHNlXG4pOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgd2FudGVkID0gbmV3IFNldChkZXNpcmVkLm1hcCgocmVjb3JkKSA9PiByZWNvcmRLZXkocmVjb3JkLnpvbmVOYW1lLCByZWNvcmQuaG9zdE5hbWUsIHJlY29yZC50eXBlKSkpXG4gIGNvbnN0IHJlZnVzZWQ6IHN0cmluZ1tdID0gW11cbiAgZm9yIChjb25zdCByZWNvcmQgb2YgZGVzaXJlZCkge1xuICAgIHRyeSB7XG4gICAgICBhd2FpdCBjcmVhdGVPclVwZGF0ZUNsb3VkbnNSZXNvdXJjZShjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgcmVjb3JkLCB0dGxWYWx1ZSwgd2FudGVkLCBkcnlSdW4pXG4gICAgfSBjYXRjaCAoZXJyKSB7XG4gICAgICBpZiAoIShlcnIgaW5zdGFuY2VvZiBSZWZ1c2VkRXJyb3IpKSB0aHJvdyBlcnJcbiAgICAgIGNvbnNvbGUuZXJyb3IoJ0VSUk9SJywgZXJyLm1lc3NhZ2UpXG4gICAgICByZWZ1c2VkLnB1c2goZXJyLm1lc3NhZ2UpXG4gICAgfVxuICB9XG4gIGlmIChyZWZ1c2VkLmxlbmd0aCkge1xuICAgIHRocm93IG5ldyBFcnJvcihgJHtyZWZ1c2VkLmxlbmd0aH0gZXhwb3J0JHtyZWZ1c2VkLmxlbmd0aCA9PT0gMSA/ICcnIDogJ3MnfSByZWZ1c2VkJHtwcnVuZSA/ICcsIHNvIG5vdGhpbmcgd2FzIHBydW5lZCcgOiAnJ306ICR7cmVmdXNlZC5qb2luKCc7ICcpfWApXG4gIH1cbn1cblxuLyoqIEZvcmdldHMgdGhlIGNhY2hlZCB6b25lIGxpc3RpbmdzLCBiZXR3ZWVuIHRlc3RzLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGNsZWFyWm9uZUNhY2hlKCk6IHZvaWQge1xuICB6b25lUmVjb3Jkc0NhY2hlLmNsZWFyKClcbn1cblxuYXN5bmMgZnVuY3Rpb24gYWRkUmVjb3JkKGNsb3VkbnNVc2VybmFtZTogc3RyaW5nLCBjbG91ZG5zUGFzc3dvcmQ6IHN0cmluZywgZGVzaXJlZDogRGVzaXJlZFJlY29yZCwgdHRsVmFsdWU6IHN0cmluZywgbm90ZTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHJlc3VsdCA9IGF3YWl0IGNsb3VkbnNSZXN0Q2FsbChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgJ1BPU1QnLCAnL2Rucy9hZGQtcmVjb3JkLmpzb24nLCB7XG4gICAgJ2RvbWFpbi1uYW1lJzogZGVzaXJlZC56b25lTmFtZSxcbiAgICBob3N0OiBkZXNpcmVkLmhvc3ROYW1lLFxuICAgICdyZWNvcmQtdHlwZSc6IGRlc2lyZWQudHlwZSxcbiAgICByZWNvcmQ6IGRlc2lyZWQudmFsdWUsXG4gICAgdHRsOiB0dGxWYWx1ZSxcbiAgICAuLi4oZGVzaXJlZC5wcmlvcml0eSAhPT0gdW5kZWZpbmVkID8geyBwcmlvcml0eTogZGVzaXJlZC5wcmlvcml0eSB9IDoge30pLFxuICB9KVxuICBhc3NlcnRTdWNjZXNzKHJlc3VsdCwgJ0FkZCByZWNvcmQnKVxuICB6b25lUmVjb3Jkc0NhY2hlLmRlbGV0ZShkZXNpcmVkLnpvbmVOYW1lKVxuICBjb25zdCBjcmVhdGVkSWQgPSByZXN1bHQ/LmRhdGE/LmlkXG4gIGlmIChjcmVhdGVkSWQpIGF3YWl0IHNldFJlY29yZE5vdGUoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsIGRlc2lyZWQuem9uZU5hbWUsIFN0cmluZyhjcmVhdGVkSWQpLCBub3RlLCBmYWxzZSlcbn1cblxuLyoqXG4gKiBTd2FwcyByZWNvcmRzIG9mIGFub3RoZXIgdHlwZSBmb3IgdGhlIGV4cG9ydCdzIHJlY29yZCwgc3VjaCBhcyBhbiBBTElBUyBmb3IgYSBDTkFNRS5cbiAqXG4gKiBDbG91RE5TIGNhbid0IGNoYW5nZSBhIHJlY29yZCdzIHR5cGUsIGFuZCB3b24ndCBhZGQgdGhlIG5ldyByZWNvcmQgd2hpbGUgdGhlIG9sZCBvbmUgY29sbGlkZXMsIHNvXG4gKiB0aGUgb2xkIG9uZXMgZ28gZmlyc3QgYW5kIHRoZSBuZXcgb25lIGlzIGFkZGVkIHN0cmFpZ2h0IGFmdGVyOiB0aGUgaG9zdCBpcyB3aXRob3V0IGEgcmVjb3JkIG9ubHlcbiAqIGJldHdlZW4gdGhvc2UgdHdvIGNhbGxzLiBJZiB0aGUgYWRkIGZhaWxzLCB0aGUgb2xkIHJlY29yZHMgYXJlIHB1dCBiYWNrIGFzIHRoZXkgd2VyZSwgbm90ZVxuICogaW5jbHVkZWQsIHNvIGEgZmFpbGVkIHN3aXRjaCBsZWF2ZXMgdGhlIGhvc3Qgc2VydmluZyB3aGF0IGl0IHNlcnZlZCBiZWZvcmUuXG4gKi9cbmFzeW5jIGZ1bmN0aW9uIHJlcGxhY2VSZWNvcmRzKFxuICBjbG91ZG5zVXNlcm5hbWU6IHN0cmluZyxcbiAgY2xvdWRuc1Bhc3N3b3JkOiBzdHJpbmcsXG4gIGRlc2lyZWQ6IERlc2lyZWRSZWNvcmQsXG4gIHR0bFZhbHVlOiBzdHJpbmcsXG4gIG5vdGU6IHN0cmluZyxcbiAgcmVwbGFjZWQ6IENsb3VkbnNSZWNvcmRbXVxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHsgem9uZU5hbWUgfSA9IGRlc2lyZWRcbiAgY29uc3QgZGVsZXRlZDogQ2xvdWRuc1JlY29yZFtdID0gW11cbiAgdHJ5IHtcbiAgICBmb3IgKGNvbnN0IHJlY29yZCBvZiByZXBsYWNlZCkge1xuICAgICAgY29uc3QgcmVzdWx0ID0gYXdhaXQgY2xvdWRuc1Jlc3RDYWxsKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCAnUE9TVCcsICcvZG5zL2RlbGV0ZS1yZWNvcmQuanNvbicsIHtcbiAgICAgICAgJ2RvbWFpbi1uYW1lJzogem9uZU5hbWUsXG4gICAgICAgICdyZWNvcmQtaWQnOiByZWNvcmQuaWQsXG4gICAgICB9KVxuICAgICAgYXNzZXJ0U3VjY2VzcyhyZXN1bHQsICdEZWxldGUgcmVjb3JkJylcbiAgICAgIGRlbGV0ZWQucHVzaChyZWNvcmQpXG4gICAgfVxuICAgIHpvbmVSZWNvcmRzQ2FjaGUuZGVsZXRlKHpvbmVOYW1lKVxuICAgIGF3YWl0IGFkZFJlY29yZChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgZGVzaXJlZCwgdHRsVmFsdWUsIG5vdGUpXG4gIH0gY2F0Y2ggKGVycikge1xuICAgIHpvbmVSZWNvcmRzQ2FjaGUuZGVsZXRlKHpvbmVOYW1lKVxuICAgIGNvbnN0IHJlc3RvcmVkOiBzdHJpbmdbXSA9IFtdXG4gICAgZm9yIChjb25zdCByZWNvcmQgb2YgZGVsZXRlZCkge1xuICAgICAgdHJ5IHtcbiAgICAgICAgY29uc3Qgb2xkOiBEZXNpcmVkUmVjb3JkID0ge1xuICAgICAgICAgIHpvbmVOYW1lLFxuICAgICAgICAgIGhvc3ROYW1lOiByZWNvcmQuaG9zdCxcbiAgICAgICAgICB0eXBlOiByZWNvcmQudHlwZSxcbiAgICAgICAgICB2YWx1ZTogcmVjb3JkLnJlY29yZCxcbiAgICAgICAgICAuLi4ocmVjb3JkLnByaW9yaXR5ICE9PSB1bmRlZmluZWQgJiYgcmVjb3JkLnByaW9yaXR5ICE9PSBudWxsICYmIHJlY29yZC5wcmlvcml0eSAhPT0gJycgPyB7IHByaW9yaXR5OiBTdHJpbmcocmVjb3JkLnByaW9yaXR5KSB9IDoge30pLFxuICAgICAgICAgIHN0YWNrTmFtZTogJycsXG4gICAgICAgICAgZXhwb3J0TmFtZTogJycsXG4gICAgICAgIH1cbiAgICAgICAgYXdhaXQgYWRkUmVjb3JkKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCBvbGQsIFN0cmluZyhyZWNvcmQudHRsKSwgcmVjb3JkLm5vdGUgfHwgJycpXG4gICAgICAgIHJlc3RvcmVkLnB1c2goYCR7cmVjb3JkLnR5cGV9ICR7cmVjb3JkLnJlY29yZH1gKVxuICAgICAgfSBjYXRjaCAocmVzdG9yZUVycikge1xuICAgICAgICBjb25zb2xlLmVycm9yKCdFUlJPUiBjb3VsZCBub3QgcmVzdG9yZScsIHJlY29yZC50eXBlLCByZWNvcmQucmVjb3JkLCAnYXQnLCByZWNvcmQuaG9zdCB8fCAnKGFwZXgpJywgem9uZU5hbWUsICctJywgKHJlc3RvcmVFcnIgYXMgRXJyb3IpLm1lc3NhZ2UpXG4gICAgICB9XG4gICAgfVxuICAgIGNvbnN0IGxvc3QgPSBkZWxldGVkLmxlbmd0aCAtIHJlc3RvcmVkLmxlbmd0aFxuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBSZXBsYWNlIGZhaWxlZDogJHsoZXJyIGFzIEVycm9yKS5tZXNzYWdlfS4gYCArXG4gICAgICAgIChsb3N0XG4gICAgICAgICAgPyBgJHtsb3N0fSBvZiB0aGUgb2xkIHJlY29yZHMgY291bGQgTk9UIGJlIHB1dCBiYWNrOyBmaXggJHtkZXNpcmVkLmhvc3ROYW1lIHx8ICcoYXBleCknfS4ke3pvbmVOYW1lfSBieSBoYW5kYFxuICAgICAgICAgIDogcmVzdG9yZWQubGVuZ3RoXG4gICAgICAgICAgICA/IGBQdXQgYmFjayAke3Jlc3RvcmVkLmpvaW4oJywgJyl9YFxuICAgICAgICAgICAgOiAnTm90aGluZyB3YXMgZGVsZXRlZCcpXG4gICAgKVxuICB9XG4gIGF3YWl0IHZlcmlmeVJlY29yZChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgZGVzaXJlZCwgdHRsVmFsdWUpXG4gIGNvbnN0IGxlZnQgPSAoYXdhaXQgbGlzdFpvbmVSZWNvcmRzKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCB6b25lTmFtZSwgdHJ1ZSkpLmZpbHRlcigocmVjb3JkKSA9PiByZXBsYWNlZC5zb21lKChvbGQpID0+IG9sZC5pZCA9PT0gcmVjb3JkLmlkKSlcbiAgaWYgKGxlZnQubGVuZ3RoKSB0aHJvdyBuZXcgRXJyb3IoYFZlcmlmaWNhdGlvbiBmYWlsZWQ6ICR7ZGVzY3JpYmUobGVmdCl9IHN0aWxsIGF0ICR7ZGVzaXJlZC5ob3N0TmFtZX0uJHt6b25lTmFtZX0gYWZ0ZXIgdGhlIHJlcGxhY2VgKVxufVxuXG4vKipcbiAqIFJlYWRzIHRoZSByZWNvcmQgYmFjayBhbmQgY29tcGxhaW5zIGlmIGl0IGlzIG5vdCB3aGF0IHdhcyBqdXN0IHdyaXR0ZW4uXG4gKlxuICogV2l0aG91dCB0aGlzIHRoZSBsb2cgcmVwb3J0cyBpbnRlbnQgcmF0aGVyIHRoYW4gb3V0Y29tZSwgd2hpY2ggaXMgaG93IGEgY3V0b3ZlciB0aGF0IG5ldmVyXG4gKiBoYXBwZW5lZCBjYW4gbG9vayBsaWtlIGEgY2xlYW4gcnVuLiBOb3RlIHRoaXMgY29uZmlybXMgdGhlIHN0b3JlZCByZWNvcmQgb25seSDigJQgQ2xvdUROUyByZXNvbHZlc1xuICogQUxJQVMgdGFyZ2V0cyBvbiBpdHMgb3duIHNjaGVkdWxlLCBzbyB3aGF0IHRoZSB6b25lICpzZXJ2ZXMqIGNhbiBsYWcgdGhlIHJlY29yZCBieSBhIGxvbmcgd2F5LlxuICovXG5hc3luYyBmdW5jdGlvbiB2ZXJpZnlSZWNvcmQoY2xvdWRuc1VzZXJuYW1lOiBzdHJpbmcsIGNsb3VkbnNQYXNzd29yZDogc3RyaW5nLCBkZXNpcmVkOiBEZXNpcmVkUmVjb3JkLCB0dGxWYWx1ZTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHJlY29yZHMgPSBhd2FpdCBsaXN0Wm9uZVJlY29yZHMoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsIGRlc2lyZWQuem9uZU5hbWUsIHRydWUpXG4gIGNvbnN0IHN0b3JlZCA9IHJlY29yZHMuZmluZCgocmVjb3JkKSA9PiByZWNvcmQuaG9zdCA9PT0gZGVzaXJlZC5ob3N0TmFtZSAmJiByZWNvcmQudHlwZSA9PT0gZGVzaXJlZC50eXBlKVxuICBpZiAoIXN0b3JlZCkge1xuICAgIHRocm93IG5ldyBFcnJvcihgVmVyaWZpY2F0aW9uIGZhaWxlZDogJHtkZXNpcmVkLmhvc3ROYW1lfS4ke2Rlc2lyZWQuem9uZU5hbWV9ICR7ZGVzaXJlZC50eXBlfSBpcyBtaXNzaW5nIGFmdGVyIHdyaXRlYClcbiAgfVxuICBpZiAoc3RvcmVkLnJlY29yZCAhPT0gZGVzaXJlZC52YWx1ZSB8fCBTdHJpbmcoc3RvcmVkLnR0bCkgIT09IFN0cmluZyh0dGxWYWx1ZSkgfHwgIXNhbWVQcmlvcml0eShzdG9yZWQsIGRlc2lyZWQpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYFZlcmlmaWNhdGlvbiBmYWlsZWQ6ICR7ZGVzaXJlZC5ob3N0TmFtZX0uJHtkZXNpcmVkLnpvbmVOYW1lfSAke2Rlc2lyZWQudHlwZX0gaXMgJHtzdG9yZWQucmVjb3JkfSAodHRsICR7c3RvcmVkLnR0bH0sIHByaW9yaXR5ICR7c3RvcmVkLnByaW9yaXR5ID8/ICctJ30pLCBleHBlY3RlZCAke2Rlc2lyZWQudmFsdWV9ICh0dGwgJHt0dGxWYWx1ZX0sIHByaW9yaXR5ICR7ZGVzaXJlZC5wcmlvcml0eSA/PyAnLSd9KWBcbiAgICApXG4gIH1cbn1cblxuLyoqIFdoZXRoZXIgYSBzdG9yZWQgcmVjb3JkIGhhcyB0aGUgcHJlZmVyZW5jZSB0aGUgZXhwb3J0IGFza3MgZm9yOyBvbmx5IE1YIGV4cG9ydHMgYXNrIGZvciBvbmUuICovXG5mdW5jdGlvbiBzYW1lUHJpb3JpdHkoc3RvcmVkOiBDbG91ZG5zUmVjb3JkLCBkZXNpcmVkOiBEZXNpcmVkUmVjb3JkKTogYm9vbGVhbiB7XG4gIHJldHVybiBkZXNpcmVkLnByaW9yaXR5ID09PSB1bmRlZmluZWQgfHwgU3RyaW5nKHN0b3JlZC5wcmlvcml0eSkgPT09IGRlc2lyZWQucHJpb3JpdHlcbn1cblxuLyoqXG4gKiBEZWxldGVzIG1hbmFnZWQgcmVjb3JkcyB3aG9zZSBleHBvcnQgbm8gbG9uZ2VyIGV4aXN0cy5cbiAqXG4gKiBPbmx5IHJlY29yZHMgY2FycnlpbmcgdGhpcyB0b29sJ3Mgbm90ZSBhcmUgY29uc2lkZXJlZCwgYW5kIHdoZW4gLS1zdGFjayB3YXMgZ2l2ZW4gb25seSB0aG9zZVxuICogd2hvc2Ugbm90ZSBuYW1lcyBvbmUgb2YgdGhvc2Ugc3RhY2tzIOKAlCBvdGhlcndpc2Ugc3luY2luZyBvbmUgc3RhY2sgd291bGQgZGVsZXRlIHRoZSByZWNvcmRzIG9mXG4gKiBhbm90aGVyLlxuICovXG5hc3luYyBmdW5jdGlvbiBwcnVuZU9ycGhhbnMoXG4gIGNsb3VkbnNVc2VybmFtZTogc3RyaW5nLFxuICBjbG91ZG5zUGFzc3dvcmQ6IHN0cmluZyxcbiAgem9uZU5hbWVzOiBzdHJpbmdbXSxcbiAgZGVzaXJlZDogRGVzaXJlZFJlY29yZFtdLFxuICBzdGFja1Njb3BlOiBTZXQ8c3RyaW5nPiB8IHVuZGVmaW5lZCxcbiAgb3B0aW9uczogT3B0aW9uc1xuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IGRlc2lyZWRLZXlzID0gbmV3IFNldChkZXNpcmVkLm1hcCgocmVjb3JkKSA9PiByZWNvcmRLZXkocmVjb3JkLnpvbmVOYW1lLCByZWNvcmQuaG9zdE5hbWUsIHJlY29yZC50eXBlKSkpXG4gIGNvbnN0IG9ycGhhbnM6IHsgem9uZU5hbWU6IHN0cmluZzsgcmVjb3JkOiBDbG91ZG5zUmVjb3JkIH1bXSA9IFtdXG5cbiAgZm9yIChjb25zdCB6b25lTmFtZSBvZiB6b25lTmFtZXMpIHtcbiAgICBmb3IgKGNvbnN0IHJlY29yZCBvZiBhd2FpdCBsaXN0Wm9uZVJlY29yZHMoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsIHpvbmVOYW1lLCB0cnVlKSkge1xuICAgICAgY29uc3Qgc3RhY2sgPSBub3RlU3RhY2tOYW1lKHJlY29yZClcbiAgICAgIGlmIChzdGFjayA9PT0gdW5kZWZpbmVkKSBjb250aW51ZSAvLyBub3Qgb3Vyc1xuICAgICAgaWYgKHN0YWNrU2NvcGUgJiYgIXN0YWNrU2NvcGUuaGFzKHN0YWNrKSkgY29udGludWUgLy8gYW5vdGhlciBzdGFjaydzXG4gICAgICBpZiAoZGVzaXJlZEtleXMuaGFzKHJlY29yZEtleSh6b25lTmFtZSwgcmVjb3JkLmhvc3QsIHJlY29yZC50eXBlKSkpIGNvbnRpbnVlIC8vIHN0aWxsIHdhbnRlZFxuICAgICAgb3JwaGFucy5wdXNoKHsgem9uZU5hbWUsIHJlY29yZCB9KVxuICAgIH1cbiAgfVxuXG4gIGlmICghb3JwaGFucy5sZW5ndGgpIHtcbiAgICBjb25zb2xlLmxvZygnUFJVTkUgbm9uZScpXG4gICAgcmV0dXJuXG4gIH1cblxuICBmb3IgKGNvbnN0IHsgem9uZU5hbWUsIHJlY29yZCB9IG9mIG9ycGhhbnMpIHtcbiAgICBjb25zdCBuYW1lID0gcmVjb3JkLmhvc3QgPyBgJHtyZWNvcmQuaG9zdH0uJHt6b25lTmFtZX1gIDogem9uZU5hbWVcbiAgICBjb25zb2xlLmxvZyhvcHRpb25zLmRyeVJ1biA/ICdXT1VMRCBQUlVORScgOiAnUFJVTkUnLCBuYW1lLCByZWNvcmQudHlwZSwgcmVjb3JkLnJlY29yZCwgJ1pPTkUnLCB6b25lTmFtZSlcbiAgfVxuXG4gIGNvbnN0IG92ZXJDYXAgPSBvcnBoYW5zLmxlbmd0aCA+IG9wdGlvbnMubWF4UHJ1bmVcbiAgaWYgKG9wdGlvbnMuZHJ5UnVuKSB7XG4gICAgaWYgKG92ZXJDYXApIGNvbnNvbGUud2FybignV0FSTicsIGBBIHJlYWwgcnVuIHdvdWxkIHJlZnVzZTogJHtvcnBoYW5zLmxlbmd0aH0gcmVjb3JkcyBleGNlZWRzIC0tbWF4LXBydW5lICR7b3B0aW9ucy5tYXhQcnVuZX1gKVxuICAgIHJldHVyblxuICB9XG4gIGlmIChvdmVyQ2FwKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKGBSZWZ1c2luZyB0byBkZWxldGUgJHtvcnBoYW5zLmxlbmd0aH0gcmVjb3JkcyBpbiBvbmUgcnVuIChsaW1pdCAke29wdGlvbnMubWF4UHJ1bmV9KTsgcmFpc2UgLS1tYXgtcHJ1bmUgaWYgdGhpcyBpcyBpbnRlbmRlZGApXG4gIH1cblxuICBmb3IgKGNvbnN0IHsgem9uZU5hbWUsIHJlY29yZCB9IG9mIG9ycGhhbnMpIHtcbiAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBjbG91ZG5zUmVzdENhbGwoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsICdQT1NUJywgJy9kbnMvZGVsZXRlLXJlY29yZC5qc29uJywge1xuICAgICAgJ2RvbWFpbi1uYW1lJzogem9uZU5hbWUsXG4gICAgICAncmVjb3JkLWlkJzogcmVjb3JkLmlkLFxuICAgIH0pXG4gICAgYXNzZXJ0U3VjY2VzcyhyZXN1bHQsICdEZWxldGUgcmVjb3JkJylcbiAgfVxufVxuXG4vKipcbiAqIFR1cm5zIGFuIGV4cG9ydCBuYW1lIGludG8gdGhlIHJlY29yZCBpdCBkZXNjcmliZXM6IENsb3VETlM6PHR5cGU+Ojxob3N0IGxhYmVscy4uLj4uXG4gKlxuICogREtJTSBpcyB0aGUgb25lIGZvcm0gdGhhdCBpcyBub3QgYSByZWNvcmQgdHlwZS4gQW4gZXhwb3J0IG5hbWUgbWF5IG9ubHkgaG9sZCBsZXR0ZXJzLCBkaWdpdHMsXG4gKiBjb2xvbnMgYW5kIGh5cGhlbnMsIGFuZCBhIERLSU0gcmVjb3JkIGxpdmVzIHVuZGVyIGBfZG9tYWlua2V5YCwgd2hpY2ggbm8gZXhwb3J0IG5hbWUgY2FuIHNwZWxsLlxuICogU28gQ2xvdUROUzpES0lNOjxzZWxlY3Rvcj46ZXhhbXBsZTpvcmcgc3RhbmRzIGZvciB0aGUgQ05BTUUgPHNlbGVjdG9yPi5fZG9tYWlua2V5LmV4YW1wbGUub3JnIC1cbiAqIHRoZSBzaGFwZSBTRVMgRWFzeSBES0lNIGFza3MgZm9yLCB0aHJlZSBvZiB0aGVtIHBlciBkb21haW4uXG4gKlxuICogRE1BUkMgaXMgdGhlIHNhbWUga2luZCBvZiBmb3JtIGZvciBgX2RtYXJjYDogQ2xvdUROUzpETUFSQzpleGFtcGxlOm9yZyBzdGFuZHMgZm9yIHRoZSBUWFQgcmVjb3JkXG4gKiBfZG1hcmMuZXhhbXBsZS5vcmcsIHdob3NlIHRleHQgaXMgdGhlIGV4cG9ydCB2YWx1ZSwgc3VjaCBhcyBgdj1ETUFSQzE7IHA9bm9uZWAuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBwYXJzZUV4cG9ydE5hbWUoZXhwb3J0TmFtZTogc3RyaW5nKTogeyByZXNvdXJjZVR5cGU6IHN0cmluZzsgcmVzb3VyY2VOYW1lOiBzdHJpbmcgfSB7XG4gIGNvbnN0IG5hbWVQYXJ0cyA9IGV4cG9ydE5hbWUuc3BsaXQoJzonKVxuICBpZiAobmFtZVBhcnRzWzFdID09PSAnRE1BUkMnKSB7XG4gICAgY29uc3QgZG9tYWluUGFydHMgPSBuYW1lUGFydHMuc2xpY2UoMilcbiAgICBpZiAoZG9tYWluUGFydHMubGVuZ3RoIDwgMiB8fCBkb21haW5QYXJ0cy5zb21lKChwYXJ0KSA9PiAhcGFydCkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihgRXhwb3J0ICR7ZXhwb3J0TmFtZX0gbXVzdCBiZSBDbG91RE5TOkRNQVJDOjxkb21haW4gbGFiZWxzPmApXG4gICAgfVxuICAgIHJldHVybiB7IHJlc291cmNlVHlwZTogJ1RYVCcsIHJlc291cmNlTmFtZTogYF9kbWFyYy4ke2RvbWFpblBhcnRzLmpvaW4oJy4nKX1gIH1cbiAgfVxuICBpZiAobmFtZVBhcnRzWzFdID09PSAnREtJTScpIHtcbiAgICBjb25zdCBbc2VsZWN0b3IsIC4uLmRvbWFpblBhcnRzXSA9IG5hbWVQYXJ0cy5zbGljZSgyKVxuICAgIGlmICghc2VsZWN0b3IgfHwgZG9tYWluUGFydHMubGVuZ3RoIDwgMikge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKGBFeHBvcnQgJHtleHBvcnROYW1lfSBtdXN0IGJlIENsb3VETlM6REtJTTo8c2VsZWN0b3I+Ojxkb21haW4gbGFiZWxzPmApXG4gICAgfVxuICAgIHJldHVybiB7IHJlc291cmNlVHlwZTogJ0NOQU1FJywgcmVzb3VyY2VOYW1lOiBgJHtzZWxlY3Rvcn0uX2RvbWFpbmtleS4ke2RvbWFpblBhcnRzLmpvaW4oJy4nKX1gIH1cbiAgfVxuICByZXR1cm4geyByZXNvdXJjZVR5cGU6IG5hbWVQYXJ0c1sxXSwgcmVzb3VyY2VOYW1lOiBuYW1lUGFydHMuc2xpY2UoMikuam9pbignLicpIH1cbn1cblxuLyoqXG4gKiBTcGxpdHMgYW4gZXhwb3J0IHZhbHVlIGludG8gdGhlIHJlY29yZCBhbmQsIGZvciBNWCwgaXRzIHByZWZlcmVuY2U6IGFuIE1YIGV4cG9ydCdzIHZhbHVlIGlzXG4gKiBgPHByaW9yaXR5PiA8bWFpbCBzZXJ2ZXI+YCwgc3VjaCBhcyBgMSBtYWlsLmV4YW1wbGUub3JnYCwgYXMgdGhlIHJlY29yZCBpcyB3cml0dGVuIGluIGEgem9uZSBmaWxlLlxuICogRXZlcnkgb3RoZXIgdHlwZSdzIHZhbHVlIGlzIHRoZSByZWNvcmQgYXMtaXMuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBwYXJzZUV4cG9ydFZhbHVlKGV4cG9ydE5hbWU6IHN0cmluZywgcmVzb3VyY2VUeXBlOiBzdHJpbmcsIHZhbHVlOiBzdHJpbmcpOiB7IHZhbHVlOiBzdHJpbmc7IHByaW9yaXR5Pzogc3RyaW5nIH0ge1xuICBpZiAocmVzb3VyY2VUeXBlICE9PSAnTVgnKSByZXR1cm4geyB2YWx1ZSB9XG4gIGNvbnN0IG1hdGNoID0gdmFsdWUudHJpbSgpLm1hdGNoKC9eKFxcZCspXFxzKyhcXFMrKSQvKVxuICBpZiAoIW1hdGNoKSB0aHJvdyBuZXcgRXJyb3IoYEV4cG9ydCAke2V4cG9ydE5hbWV9IG11c3QgaGF2ZSB0aGUgdmFsdWUgXCI8cHJpb3JpdHk+IDxtYWlsIHNlcnZlcj5cIiwgc3VjaCBhcyBcIjEgbWFpbC5leGFtcGxlLm9yZ1wiYClcbiAgcmV0dXJuIHsgdmFsdWU6IG1hdGNoWzJdLCBwcmlvcml0eTogU3RyaW5nKE51bWJlcihtYXRjaFsxXSkpIH1cbn1cblxuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIG1haW4oKSB7XG4gIC8vIFBhcnNlZCBiZWZvcmUgdGhlIGJhbm5lciBzbyAtLXZlcnNpb24gYW5kIC0taGVscCBwcmludCBvbmx5IHdoYXQgYSBjYWxsZXIgYXNrZWQgZm9yLlxuICBjb25zdCBvcHRpb25zID0gcGFyc2VBcmdzKHByb2Nlc3MuYXJndi5zbGljZSgyKSlcbiAgY29uc29sZS5sb2coJ0Nsb3VETlMgQ2xvdWRGb3JtYXRpb24gU3luYyBieSBLZW5uZXRoIEZhbGNrIDxrZW5udUBjbG91ZGVuLm5ldD4gKEMpIENsb3VkZW4gT3kgMjAyMC0yMDI2JylcblxuICBpZiAoIW9wdGlvbnMudXNlcm5hbWUgfHwgIW9wdGlvbnMucGFzc3dvcmRQYXJhbWV0ZXIpIHtcbiAgICBjb25zb2xlLmVycm9yKFVTQUdFKVxuICAgIHByb2Nlc3MuZXhpdCgxKVxuICB9XG4gIGlmIChvcHRpb25zLmZvcmNlUHJ1bmUgJiYgIW9wdGlvbnMuem9uZU5hbWVzLmxlbmd0aCkge1xuICAgIGNvbnNvbGUuZXJyb3IoJy0tZm9yY2UtcHJ1bmUgbmVlZHMgYXQgbGVhc3Qgb25lIC0tem9uZTogd2l0aCBubyBleHBvcnRzIHRoZXJlIGlzIG5vdGhpbmcgdG8gaW5mZXIgYSB6b25lIGZyb20nKVxuICAgIHByb2Nlc3MuZXhpdCgxKVxuICB9XG5cbiAgY29uc3Qgc3NtID0gbmV3IFNTTUNsaWVudCh7fSlcbiAgY29uc3Qgem9uZUNhY2hlID0ge31cblxuICBjb25zdCByZXNwb25zZSA9IGF3YWl0IHNzbS5zZW5kKFxuICAgIG5ldyBHZXRQYXJhbWV0ZXJDb21tYW5kKHtcbiAgICAgIE5hbWU6IG9wdGlvbnMucGFzc3dvcmRQYXJhbWV0ZXIsXG4gICAgICBXaXRoRGVjcnlwdGlvbjogdHJ1ZSxcbiAgICB9KVxuICApXG4gIGNvbnN0IGNsb3VkbnNQYXNzd29yZCA9IHJlc3BvbnNlLlBhcmFtZXRlcj8uVmFsdWUgfHwgJydcblxuICAvLyBDb2xsZWN0IGV2ZXJ5dGhpbmcgdGhlIGV4cG9ydHMgYXNrIGZvciBiZWZvcmUgd3JpdGluZyBhbnl0aGluZywgc28gcHJ1bmluZyBjYW4gY29tcGFyZSBhZ2FpbnN0XG4gIC8vIHRoZSBjb21wbGV0ZSBwaWN0dXJlIHJhdGhlciB0aGFuIGFnYWluc3Qgd2hhdGV2ZXIgaGFzIGJlZW4gcHJvY2Vzc2VkIHNvIGZhci5cbiAgY29uc3QgZGVzaXJlZDogRGVzaXJlZFJlY29yZFtdID0gW11cbiAgLyoqIEV2ZXJ5IHNwZWxsaW5nIG9mIGEgc3RhY2sgdGhhdCBtYXRjaGVkLCBzbyAtLXN0YWNrIGNhbiBiZSBnaXZlbiBhcyBhIG5hbWUgb3IgYSBmdWxsIEFSTi4gKi9cbiAgY29uc3QgbWF0Y2hlZFN0YWNrcyA9IG5ldyBTZXQ8c3RyaW5nPigpXG4gIC8qKiBTaG9ydCBuYW1lcyBvbmx5LCB3aGljaCBpcyB0aGUgZm9ybSBvd25lcnNoaXAgbm90ZXMgY2FycnksIHNvIHBydW5pbmcgY2FuIGJlIHNjb3BlZCBieSB0aGVtLiAqL1xuICBjb25zdCBtYXRjaGVkU3RhY2tOYW1lcyA9IG5ldyBTZXQ8c3RyaW5nPigpXG4gIGNvbnN0IGNsb3VkRm9ybWF0aW9uID0gbmV3IENsb3VkRm9ybWF0aW9uQ2xpZW50KHt9KVxuICBsZXQgbmV4dFRva2VuXG4gIGRvIHtcbiAgICBjb25zdCByZXNwb25zZTogTGlzdEV4cG9ydHNPdXRwdXQgPSBhd2FpdCBjbG91ZEZvcm1hdGlvbi5zZW5kKG5ldyBMaXN0RXhwb3J0c0NvbW1hbmQoeyBOZXh0VG9rZW46IG5leHRUb2tlbiB9KSlcbiAgICBmb3IgKGNvbnN0IGV4cG9ydE9iaiBvZiByZXNwb25zZS5FeHBvcnRzIHx8IFtdKSB7XG4gICAgICBjb25zdCBzdGFja01hdGNoID0gZXhwb3J0T2JqLkV4cG9ydGluZ1N0YWNrSWQ/Lm1hdGNoKC9eYXJuOlteOl0rOmNsb3VkZm9ybWF0aW9uOlteOl0rOlteOl0rOnN0YWNrXFwvKFteL10rKVxcLy8pXG4gICAgICBjb25zdCBzdGFja05hbWUgPSBzdGFja01hdGNoID8gc3RhY2tNYXRjaFsxXSA6IGV4cG9ydE9iai5FeHBvcnRpbmdTdGFja0lkIHx8ICcnXG4gICAgICBpZiAob3B0aW9ucy5zdGFja05hbWVzLmxlbmd0aCAmJiAhb3B0aW9ucy5zdGFja05hbWVzLmluY2x1ZGVzKGV4cG9ydE9iai5FeHBvcnRpbmdTdGFja0lkIHx8ICcnKSAmJiAhb3B0aW9ucy5zdGFja05hbWVzLmluY2x1ZGVzKHN0YWNrTmFtZSkpIHtcbiAgICAgICAgY29udGludWVcbiAgICAgIH1cbiAgICAgIGlmICghZXhwb3J0T2JqLk5hbWU/Lm1hdGNoKC9eQ2xvdUROUzovKSkgY29udGludWVcblxuICAgICAgY29uc3QgeyByZXNvdXJjZVR5cGUsIHJlc291cmNlTmFtZSB9ID0gcGFyc2VFeHBvcnROYW1lKGV4cG9ydE9iai5OYW1lKVxuICAgICAgY29uc3QgeyB2YWx1ZSwgcHJpb3JpdHkgfSA9IHBhcnNlRXhwb3J0VmFsdWUoZXhwb3J0T2JqLk5hbWUsIHJlc291cmNlVHlwZSwgZXhwb3J0T2JqLlZhbHVlISlcbiAgICAgIGNvbnN0IHsgem9uZU5hbWUsIGhvc3ROYW1lIH0gPSBhd2FpdCBhdXRvRGV0ZWN0Q2xvdWRuc0hvc3RBbmRab25lKG9wdGlvbnMudXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgcmVzb3VyY2VOYW1lLCB6b25lQ2FjaGUpXG4gICAgICBtYXRjaGVkU3RhY2tzLmFkZChzdGFja05hbWUpXG4gICAgICBtYXRjaGVkU3RhY2tOYW1lcy5hZGQoc3RhY2tOYW1lKVxuICAgICAgaWYgKGV4cG9ydE9iai5FeHBvcnRpbmdTdGFja0lkKSBtYXRjaGVkU3RhY2tzLmFkZChleHBvcnRPYmouRXhwb3J0aW5nU3RhY2tJZClcbiAgICAgIGRlc2lyZWQucHVzaCh7XG4gICAgICAgIHpvbmVOYW1lLFxuICAgICAgICBob3N0TmFtZSxcbiAgICAgICAgdHlwZTogcmVzb3VyY2VUeXBlLFxuICAgICAgICB2YWx1ZSxcbiAgICAgICAgLi4uKHByaW9yaXR5ICE9PSB1bmRlZmluZWQgPyB7IHByaW9yaXR5IH0gOiB7fSksXG4gICAgICAgIHN0YWNrTmFtZSxcbiAgICAgICAgZXhwb3J0TmFtZTogZXhwb3J0T2JqLk5hbWUsXG4gICAgICB9KVxuICAgIH1cbiAgICBuZXh0VG9rZW4gPSByZXNwb25zZS5OZXh0VG9rZW5cbiAgfSB3aGlsZSAobmV4dFRva2VuKVxuXG4gIC8qKlxuICAgKiBBIC0tc3RhY2sgdGhhdCBtYXRjaGVkIG5vdGhpbmcgaXMgbmVhcmx5IGFsd2F5cyBhIHR5cG8gb3IgYSBzdGFjayB0aGF0IGhhcyBub3QgZGVwbG95ZWQgeWV0LlxuICAgKiBJdCB1c2VkIHRvIHBhc3Mgc2lsZW50bHkgYXMgYSBuby1vcDsgd2l0aCAtLXBydW5lIHRoZSBzYW1lIGNvbmRpdGlvbiB3b3VsZCBsb29rIGxpa2UgXCJldmVyeVxuICAgKiByZWNvcmQgaXMgYW4gb3JwaGFuXCIsIHNvIGl0IGlzIGZhdGFsIHRoZXJlIGFuZCBhIHdhcm5pbmcgb3RoZXJ3aXNlLlxuICAgKlxuICAgKiAtLWZvcmNlLXBydW5lIGlzIHRoZSBleGNlcHRpb246IGEgdG9ybi1kb3duIHN0YWNrIHByb2R1Y2luZyBubyBleHBvcnRzIGlzIHByZWNpc2VseSB0aGUgY2FzZSBpdFxuICAgKiBleGlzdHMgZm9yLCBhbmQgdGhlIGNhbGxlciBoYXMgYWxyZWFkeSBoYWQgdG8gbmFtZSB0aGUgem9uZSBleHBsaWNpdGx5IHRvIGdldCB0aGlzIGZhci5cbiAgICovXG4gIGZvciAoY29uc3Qgc3RhY2tOYW1lIG9mIG9wdGlvbnMuc3RhY2tOYW1lcykge1xuICAgIGlmICghbWF0Y2hlZFN0YWNrcy5oYXMoc3RhY2tOYW1lKSkge1xuICAgICAgY29uc3QgbWVzc2FnZSA9IGBTdGFjayAke3N0YWNrTmFtZX0gcHJvZHVjZWQgbm8gQ2xvdUROUyBleHBvcnRzYFxuICAgICAgaWYgKG9wdGlvbnMucHJ1bmUgJiYgIW9wdGlvbnMuZm9yY2VQcnVuZSkgdGhyb3cgbmV3IEVycm9yKGAke21lc3NhZ2V9OyByZWZ1c2luZyB0byBwcnVuZSBvbiBhbiB1bnZlcmlmaWVkIHN0YWNrIG5hbWVgKVxuICAgICAgY29uc29sZS53YXJuKCdXQVJOJywgbWVzc2FnZSlcbiAgICB9XG4gIH1cblxuICBhd2FpdCBzeW5jUmVjb3JkcyhvcHRpb25zLnVzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsIGRlc2lyZWQsIG9wdGlvbnMudHRsLCBvcHRpb25zLmRyeVJ1biwgb3B0aW9ucy5wcnVuZSlcblxuICBpZiAoIW9wdGlvbnMucHJ1bmUpIHJldHVyblxuXG4gIGlmICghZGVzaXJlZC5sZW5ndGggJiYgIW9wdGlvbnMuZm9yY2VQcnVuZSkge1xuICAgIGNvbnNvbGUud2FybignV0FSTiBObyBleHBvcnRzIG1hdGNoZWQsIHNvIG5vdGhpbmcgaXMga25vd24gdG8gYmUgd2FudGVkOyBza2lwcGluZyBwcnVuZS4gVXNlIC0tZm9yY2UtcHJ1bmUgd2l0aCAtLXpvbmUgaWYgdGhpcyBpcyBhIHRlYXJkb3duLicpXG4gICAgcmV0dXJuXG4gIH1cblxuICBjb25zdCB6b25lTmFtZXMgPSBbLi4ubmV3IFNldChbLi4ub3B0aW9ucy56b25lTmFtZXMsIC4uLmRlc2lyZWQubWFwKChyZWNvcmQpID0+IHJlY29yZC56b25lTmFtZSldKV1cbiAgLyoqXG4gICAqIE5vdGVzIHJlY29yZCB0aGUgc2hvcnQgc3RhY2sgbmFtZSwgc28gc2NvcGluZyBvbiB0aGUgcmF3IC0tc3RhY2sgdmFsdWVzIHdvdWxkIHNpbGVudGx5IHBydW5lXG4gICAqIG5vdGhpbmcgd2hlbiBvbmUgd2FzIGdpdmVuIGFzIGFuIEFSTi4gQm90aCBzcGVsbGluZ3MgZ28gaW46IHRoZSByZXNvbHZlZCBuYW1lcyBjb3ZlciB0aGUgQVJOXG4gICAqIGNhc2UsIGFuZCB0aGUgcmF3IHZhbHVlcyBjb3ZlciAtLWZvcmNlLXBydW5lLCB3aGVyZSBhIHRvcm4tZG93biBzdGFjayByZXNvbHZlcyB0byBub3RoaW5nLlxuICAgKi9cbiAgY29uc3Qgc3RhY2tTY29wZSA9IG9wdGlvbnMuc3RhY2tOYW1lcy5sZW5ndGggPyBuZXcgU2V0KFsuLi5tYXRjaGVkU3RhY2tOYW1lcywgLi4ub3B0aW9ucy5zdGFja05hbWVzXSkgOiB1bmRlZmluZWRcbiAgYXdhaXQgcHJ1bmVPcnBoYW5zKG9wdGlvbnMudXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgem9uZU5hbWVzLCBkZXNpcmVkLCBzdGFja1Njb3BlLCBvcHRpb25zKVxufVxuIl19