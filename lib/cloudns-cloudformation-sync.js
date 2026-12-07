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
 * same host is replaced only when this tool wrote it (its note) for the same stack, and no export in
 * the run still claims it: that is an export that changed type, such as ALIAS to CNAME. A record added by hand, or one another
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
    /**
     * Only the export's own stack can give a record up. A run with --stack sees no other stack's
     * exports, so a record another stack wrote may still be claimed there even though nothing in this
     * run claims it: the note proves the tool wrote it, not that its export is gone.
     */
    const otherStack = colliding.filter((record) => noteStackName(record) !== desired.stackName);
    if (otherStack.length) {
        const stacks = [...new Set(otherStack.map((record) => noteStackName(record) || '(unknown)'))].join(', ');
        return {
            kind: 'refuse',
            reason: `${name} ${type} collides with ${describe(otherStack)} from stack ${stacks}; remove that export there, and its record (with --prune), first`,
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
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiY2xvdWRucy1jbG91ZGZvcm1hdGlvbi1zeW5jLmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsiLi4vc3JjL2Nsb3VkbnMtY2xvdWRmb3JtYXRpb24tc3luYy50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7QUFBQTs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7O0dBdUNHO0FBQ0gsb0RBQW9FO0FBQ3BFLDBFQUE0RztBQUM1RyxNQUFZLFdBQVcsd0NBQW1CO0FBRTFDLHFCQUFxQjtBQUNyQixPQUFPLENBQUMsR0FBRyxDQUFDLG1CQUFtQixHQUFHLEdBQUcsQ0FBQTtBQUVyQyxxRkFBcUY7QUFDckYsTUFBTSxXQUFXLEdBQUcsd0NBQXdDLENBQUE7QUFFNUQsMEdBQTBHO0FBQzFHLE1BQU0saUJBQWlCLEdBQUcsRUFBRSxDQUFBO0FBcUM1QixNQUFNLEtBQUssR0FBRzs7Ozs7Ozs7Ozs7OzJFQVk2RCxpQkFBaUI7Ozs7OzhGQUtFLENBQUE7QUFFOUYsbUJBQTBCLElBQWM7SUFDdEMsTUFBTSxPQUFPLEdBQVk7UUFDdkIsUUFBUSxFQUFFLEVBQUU7UUFDWixpQkFBaUIsRUFBRSxFQUFFO1FBQ3JCLEdBQUcsRUFBRSxLQUFLO1FBQ1YsVUFBVSxFQUFFLEVBQUU7UUFDZCxTQUFTLEVBQUUsRUFBRTtRQUNiLEtBQUssRUFBRSxLQUFLO1FBQ1osVUFBVSxFQUFFLEtBQUs7UUFDakIsUUFBUSxFQUFFLGlCQUFpQjtRQUMzQixNQUFNLEVBQUUsS0FBSztLQUNkLENBQUE7SUFFRDs7OztPQUlHO0lBQ0gsSUFBSSxJQUFJLENBQUMsTUFBTSxJQUFJLENBQUMsSUFBSSxDQUFDLENBQUMsQ0FBQyxDQUFDLFVBQVUsQ0FBQyxHQUFHLENBQUMsRUFBRSxDQUFDO1FBQzVDLE9BQU8sQ0FBQyxRQUFRLEdBQUcsSUFBSSxDQUFDLENBQUMsQ0FBQyxDQUFBO1FBQzFCLE9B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cG9ydHMgYW5kIGF1dG9nZW5lcmF0ZSBDbG91RE5TIHJlY29yZHMgYmFzZWQgb24gdGhlaXIgbmFtZXMgYW5kIHZhbHVlcy5cbiAqIEtlbm5ldGggRmFsY2sgPGtlbm51QGNsb3VkZW4ubmV0PiAoQykgQ2xvdWRlbiBPeSAyMDIwLTIwMjZcbiAqXG4gKiBUaGlzIHRvb2wgY2FuIGJlIHVzZWQgdG8gYXV0b2dlbmVyYXRlIENsb3VETlMgcmVjb3JkcyBmb3IgQ2xvdWRGb3JtYXRpb24gcmVzb3VyY2VzIGxpa2VcbiAqIENsb3VkRnJvbnQgZGlzdHJpYnV0aW9ucyBhbmQgQVBJIEdhdGV3YXkgZG9tYWlucy5cbiAqXG4gKiBDbG91ZEZvcm1hdGlvbiBleHBvcnQgbmFtZSBtdXN0IHNwZWNpZnkgdGhlIHJlc291cmNlIHR5cGUgYW5kIHJlY29yZCBob3N0bmFtZSBhcyBmb2xsb3dzOlxuICogQ2xvdUROUzpDTkFNRTpteWhvc3Q6ZXhhbXBsZTpvcmdcbiAqXG4gKiBDbG91ZEZvcm1hdGlvbiBleHBvcnQgdmFsdWUgbXVzdCBzcGVjaWZ5IHRoZSByZWNvcmQgdmFsdWUgYXMtaXMgKGZvciBpbnN0YW5jZSwgYSBkaXN0cmlidXRpb24gZG9tYWluIG5hbWUpOlxuICogeHh4eHh4eHh4eHh4eHguY2xvdWRmcm9udC5uZXRcbiAqXG4gKiBUaGUgYWJvdmUgZXhhbXBsZSB3aWxsIGdlbmVyYXRlIHRoZSBmb2xsb3dpbmcgcmVjb3JkIGluIHRoZSBDbG91RE5TIHpvbmUgZXhhbXBsZS5vcmc6XG4gKiBteWhvc3QuZXhhbXBsZS5vcmcgQ05BTUUgeHh4eHh4eHh4eHh4eHguY2xvdWRmcm9udC5uZXRcbiAqXG4gKiBPdGhlciByZXNvdXJjZSB0eXBlcyBhcmUgYWxzbyBhbGxvd2VkIChBLCBBQUFBLCBBTElBUywgZXRjKS5cbiAqXG4gKiAjIyBPd25lcnNoaXAgYW5kIHBydW5pbmdcbiAqXG4gKiBFdmVyeSByZWNvcmQgdGhpcyB0b29sIHdyaXRlcyBpcyBzdGFtcGVkIHdpdGggYSBDbG91RE5TIHJlY29yZCBub3RlIG5hbWluZyB0aGUgdG9vbCwgdGhlIHN0YWNrXG4gKiB3aG9zZSBleHBvcnQgcHJvZHVjZWQgaXQsIGFuZCB0aGF0IGV4cG9ydC4gVGhlIG5vdGUgaXMgd2hhdCBtYWtlcyBkZWxldGlvbiBzYWZlOiBhIHpvbmUgaG9sZHNcbiAqIHBsZW50eSBvZiByZWNvcmRzIG5vYm9keSBoZXJlIGNyZWF0ZWQsIGFuZCB3aXRob3V0IGEgbWFya2VyIHRoZXJlIGlzIG5vIHdheSB0byB0ZWxsIGFuIG9ycGhhblxuICogbGVmdCBiZWhpbmQgYnkgYSBkZWxldGVkIGV4cG9ydCBmcm9tIHNvbWV0aGluZyBhIGh1bWFuIGFkZGVkIGJ5IGhhbmQuIFJlY29yZHMgd2l0aG91dCB0aGUgbWFya2VyXG4gKiBhcmUgbmV2ZXIgY2FuZGlkYXRlcyBmb3IgZGVsZXRpb24uXG4gKlxuICogU3RhbXBpbmcgaGFwcGVucyBvbiBldmVyeSBzeW5jLCBzbyByZWNvcmRzIGNyZWF0ZWQgYmVmb3JlIHRoaXMgZmVhdHVyZSBhcmUgYWRvcHRlZCB0aGUgbmV4dCB0aW1lXG4gKiB0aGV5IGFyZSBzZWVuLiBUaGF0IGlzIHNhZmUgYmVjYXVzZSBhIHJlY29yZCBpcyBvbmx5IGV2ZXIgc3RhbXBlZCB3aGVuIGFuIGV4cG9ydCBjdXJyZW50bHkgY2xhaW1zXG4gKiBpdCDigJQgdGhlIHRvb2wgaXMgYWxyZWFkeSBvdmVyd3JpdGluZyB0aGF0IHJlY29yZCdzIHZhbHVlLCBzbyBpdCBhbHJlYWR5IG93bnMgaXQuXG4gKlxuICogUHJ1bmluZyBpcyBvcHQtaW4gYW5kIG5ldmVyIGhhcHBlbnMgYnkgYWNjaWRlbnQ6XG4gKlxuICogICAtLXBydW5lICAgICAgICBkZWxldGUgbWFuYWdlZCByZWNvcmRzIHdob3NlIGV4cG9ydCBpcyBnb25lLCBidXQgb25seSB3aGVuIHRoaXMgcnVuIGFjdHVhbGx5XG4gKiAgICAgICAgICAgICAgICAgIGZvdW5kIGV4cG9ydHMuIEFuIGVtcHR5IGV4cG9ydCBzZXQgaXMgZmFyIG1vcmUgbGlrZWx5IGEgd3JvbmcgLS1zdGFjayBvciBhbiBBV1NcbiAqICAgICAgICAgICAgICAgICAgZXJyb3IgdGhhbiBhIGdlbnVpbmUgaW5zdHJ1Y3Rpb24gdG8gZGVsZXRlIGV2ZXJ5IHJlY29yZC5cbiAqICAgLS1mb3JjZS1wcnVuZSAgYWxzbyBwcnVuZSB3aGVuIHRoZSBleHBvcnQgc2V0IGlzIGVtcHR5LCBmb3IgdGhlIHJlYWwgdGVhcmRvd24gY2FzZS4gUmVxdWlyZXMgYW5cbiAqICAgICAgICAgICAgICAgICAgZXhwbGljaXQgLS16b25lLCBiZWNhdXNlIHdpdGggbm8gZXhwb3J0cyB0aGVyZSBpcyBub3RoaW5nIHRvIGluZmVyIGEgem9uZSBmcm9tLlxuICpcbiAqIEEgY2FwIG9uIGhvdyBtYW55IHJlY29yZHMgb25lIHJ1biBtYXkgZGVsZXRlIGFwcGxpZXMgdG8gYm90aC5cbiAqL1xuaW1wb3J0IHsgU1NNQ2xpZW50LCBHZXRQYXJhbWV0ZXJDb21tYW5kIH0gZnJvbSAnQGF3cy1zZGsvY2xpZW50LXNzbSdcbmltcG9ydCB7IENsb3VkRm9ybWF0aW9uQ2xpZW50LCBMaXN0RXhwb3J0c0NvbW1hbmQsIExpc3RFeHBvcnRzT3V0cHV0IH0gZnJvbSAnQGF3cy1zZGsvY2xpZW50LWNsb3VkZm9ybWF0aW9uJ1xuaW1wb3J0ICogYXMgcXVlcnlzdHJpbmcgZnJvbSAncXVlcnlzdHJpbmcnXG5cbi8vIExvYWQgfi8uYXdzL2NvbmZpZ1xucHJvY2Vzcy5lbnYuQVdTX1NES19MT0FEX0NPTkZJRyA9ICcxJ1xuXG4vKiogTWFya3MgYSByZWNvcmQgYXMgb3Vycy4gUHJlc2VudCBpbiB0aGUgbm90ZSBvZiBldmVyeSByZWNvcmQgdGhpcyB0b29sIG1hbmFnZXMuICovXG5jb25zdCBOT1RFX01BUktFUiA9ICdtYW5hZ2VkLWJ5PWNsb3VkbnMtY2xvdWRmb3JtYXRpb24tc3luYydcblxuLyoqIE1vc3QgcmVjb3JkcyBvbmUgcnVuIHdpbGwgZGVsZXRlIGJlZm9yZSByZWZ1c2luZy4gUmFpc2Ugd2l0aCAtLW1heC1wcnVuZSB3aGVuIGl0IGlzIGdlbnVpbmVseSBtb3JlLiAqL1xuY29uc3QgREVGQVVMVF9NQVhfUFJVTkUgPSAxMFxuXG50eXBlIENsb3VkbnNSZXN0Q2FsbFJlc3BvbnNlID0gYW55XG5cbmludGVyZmFjZSBPcHRpb25zIHtcbiAgdXNlcm5hbWU6IHN0cmluZ1xuICBwYXNzd29yZFBhcmFtZXRlcjogc3RyaW5nXG4gIHR0bDogc3RyaW5nXG4gIHN0YWNrTmFtZXM6IHN0cmluZ1tdXG4gIHpvbmVOYW1lczogc3RyaW5nW11cbiAgcHJ1bmU6IGJvb2xlYW5cbiAgZm9yY2VQcnVuZTogYm9vbGVhblxuICBtYXhQcnVuZTogbnVtYmVyXG4gIGRyeVJ1bjogYm9vbGVhblxufVxuXG5leHBvcnQgaW50ZXJmYWNlIERlc2lyZWRSZWNvcmQge1xuICB6b25lTmFtZTogc3RyaW5nXG4gIGhvc3ROYW1lOiBzdHJpbmdcbiAgdHlwZTogc3RyaW5nXG4gIHZhbHVlOiBzdHJpbmdcbiAgLyoqIE1YIG9ubHk6IHRoZSBwcmVmZXJlbmNlLCBmcm9tIHRoZSBleHBvcnQgdmFsdWUncyBmaXJzdCB3b3JkICovXG4gIHByaW9yaXR5Pzogc3RyaW5nXG4gIHN0YWNrTmFtZTogc3RyaW5nXG4gIGV4cG9ydE5hbWU6IHN0cmluZ1xufVxuXG5leHBvcnQgaW50ZXJmYWNlIENsb3VkbnNSZWNvcmQge1xuICBpZDogc3RyaW5nXG4gIGhvc3Q6IHN0cmluZ1xuICB0eXBlOiBzdHJpbmdcbiAgdHRsOiBzdHJpbmdcbiAgcmVjb3JkOiBzdHJpbmdcbiAgcHJpb3JpdHk/OiBzdHJpbmcgfCBudW1iZXJcbiAgbm90ZT86IHN0cmluZ1xufVxuXG5jb25zdCBVU0FHRSA9IGBDbG91RE5TIENsb3VkRm9ybWF0aW9uIFN5bmNcblxuVXNhZ2U6IGNsb3VkbnMtY2xvdWRmb3JtYXRpb24tc3luYyAtdSA8dXNlcm5hbWU+IC1wIDxwYXNzd29yZC1wYXJhbWV0ZXI+IFtvcHRpb25zXVxuICAgICAgIGNsb3VkbnMtY2xvdWRmb3JtYXRpb24tc3luYyA8dXNlcm5hbWU+IDxwYXNzd29yZC1wYXJhbWV0ZXI+IFt0dGwgW3N0YWNrLi4uXV0gICAobGVnYWN5KVxuXG4gIC11LCAtLXVzZXJuYW1lIDxuYW1lPiAgICAgICAgIENsb3VETlMgQVBJIHN1Yi1hdXRoLXVzZXJcbiAgLXAsIC0tcGFzc3dvcmQtcGFyYW1ldGVyIDxwPiAgU1NNIHBhcmFtZXRlciBob2xkaW5nIHRoZSBlbmNyeXB0ZWQgQ2xvdUROUyBBUEkgcGFzc3dvcmRcbiAgLXQsIC0tdHRsIDxzZWNvbmRzPiAgICAgICAgICAgVFRMIGZvciBnZW5lcmF0ZWQgcmVjb3JkcyAoZGVmYXVsdCAzMDApXG4gIC1zLCAtLXN0YWNrIDxuYW1lfGFybj4gICAgICAgIExpbWl0IHRvIHRoaXMgQ2xvdWRGb3JtYXRpb24gc3RhY2s7IHJlcGVhdGFibGVcbiAgLXosIC0tem9uZSA8bmFtZT4gICAgICAgICAgICAgQWxzbyBzY2FuIHRoaXMgem9uZSB3aGVuIHBydW5pbmc7IHJlcGVhdGFibGVcbiAgICAgIC0tcHJ1bmUgICAgICAgICAgICAgICAgICAgRGVsZXRlIG1hbmFnZWQgcmVjb3JkcyB3aG9zZSBleHBvcnQgaXMgZ29uZVxuICAgICAgLS1mb3JjZS1wcnVuZSAgICAgICAgICAgICBBbHNvIHBydW5lIHdoZW4gbm8gZXhwb3J0cyB3ZXJlIGZvdW5kOyByZXF1aXJlcyAtLXpvbmVcbiAgICAgIC0tbWF4LXBydW5lIDxuPiAgICAgICAgICAgTW9zdCByZWNvcmRzIG9uZSBydW4gbWF5IGRlbGV0ZSAoZGVmYXVsdCAke0RFRkFVTFRfTUFYX1BSVU5FfSlcbiAgLW4sIC0tZHJ5LXJ1biAgICAgICAgICAgICAgICAgUmVwb3J0IHdoYXQgd291bGQgY2hhbmdlIHdpdGhvdXQgY2hhbmdpbmcgaXRcbiAgLWgsIC0taGVscCAgICAgICAgICAgICAgICAgICAgU2hvdyB0aGlzIGhlbHBcbiAgLVYsIC0tdmVyc2lvbiAgICAgICAgICAgICAgICAgU2hvdyB0aGUgdmVyc2lvblxuXG5BV1NfUFJPRklMRSBzZWxlY3RzIHRoZSBBV1MgY3JlZGVudGlhbHMsIGFzIHVzdWFsLiBERUJVRz0xIHByaW50cyBmdWxsIHN0YWNrIHRyYWNlcyBvbiBlcnJvci5gXG5cbmV4cG9ydCBmdW5jdGlvbiBwYXJzZUFyZ3MoYXJndjogc3RyaW5nW10pOiBPcHRpb25zIHtcbiAgY29uc3Qgb3B0aW9uczogT3B0aW9ucyA9IHtcbiAgICB1c2VybmFtZTogJycsXG4gICAgcGFzc3dvcmRQYXJhbWV0ZXI6ICcnLFxuICAgIHR0bDogJzMwMCcsXG4gICAgc3RhY2tOYW1lczogW10sXG4gICAgem9uZU5hbWVzOiBbXSxcbiAgICBwcnVuZTogZmFsc2UsXG4gICAgZm9yY2VQcnVuZTogZmFsc2UsXG4gICAgbWF4UHJ1bmU6IERFRkFVTFRfTUFYX1BSVU5FLFxuICAgIGRyeVJ1bjogZmFsc2UsXG4gIH1cblxuICAvKipcbiAgICogQW55dGhpbmcgbm90IHN0YXJ0aW5nIHdpdGggXCItXCIgaW4gdGhlIGZpcnN0IHBvc2l0aW9uIGlzIHRoZSBvbGQgcG9zaXRpb25hbCBmb3JtOlxuICAgKiA8dXNlcm5hbWU+IDxwYXNzd29yZC1wYXJhbWV0ZXI+IFt0dGwgW3N0YWNrLi4uXV0uIEtlcHQgd29ya2luZyBzbyBleGlzdGluZyBkZXBsb3kgc2NyaXB0cyBhbmRcbiAgICogQ0kgam9icyBkbyBub3QgaGF2ZSB0byBjaGFuZ2UgaW4gdGhlIHNhbWUgcmVsZWFzZSB0aGF0IGFkZHMgcHJ1bmluZy5cbiAgICovXG4gIGlmIChhcmd2Lmxlbmd0aCAmJiAhYXJndlswXS5zdGFydHNXaXRoKCctJykpIHtcbiAgICBvcHRpb25zLnVzZXJuYW1lID0gYXJndlswXVxuICAgIG9wdGlvbnMucGFzc3dvcmRQYXJhbWV0ZXIgPSBhcmd2WzFdIHx8ICcnXG4gICAgLyoqXG4gICAgICogT3B0aW9ucyBhcmUgc3RpbGwgaG9ub3VyZWQgYWZ0ZXIgdGhlIHBvc2l0aW9uYWwgYXJndW1lbnRzLiBUcmVhdGluZyBhIHRyYWlsaW5nIFwiLW5cIiBhcyBhXG4gICAgICogc3RhY2sgbmFtZSBpbnN0ZWFkIGlzIGhvdyBhIHJ1biB0aGUgY2FsbGVyIGJlbGlldmVkIHdhcyBhIHJlaGVhcnNhbCB3cml0ZXMgZm9yIHJlYWwg4oCUIHdoaWNoXG4gICAgICogaXMgZXhhY3RseSB3aGF0IGhhcHBlbmVkIHRoZSBmaXJzdCB0aW1lIHRoaXMgd2FzIHRlc3RlZC5cbiAgICAgKi9cbiAgICBjb25zdCByZXN0ID0gYXJndi5zbGljZSgyKVxuICAgIGNvbnN0IGZsYWdJbmRleCA9IHJlc3QuZmluZEluZGV4KChhcmcpID0+IGFyZy5zdGFydHNXaXRoKCctJykpXG4gICAgY29uc3QgcG9zaXRpb25hbCA9IGZsYWdJbmRleCA9PT0gLTEgPyByZXN0IDogcmVzdC5zbGljZSgwLCBmbGFnSW5kZXgpXG4gICAgaWYgKHBvc2l0aW9uYWxbMF0pIG9wdGlvbnMudHRsID0gcG9zaXRpb25hbFswXVxuICAgIG9wdGlvbnMuc3RhY2tOYW1lcyA9IHBvc2l0aW9uYWwuc2xpY2UoMSlcbiAgICBpZiAoZmxhZ0luZGV4ICE9PSAtMSkgYXBwbHlGbGFncyhyZXN0LnNsaWNlKGZsYWdJbmRleCksIG9wdGlvbnMpXG4gICAgcmV0dXJuIG9wdGlvbnNcbiAgfVxuXG4gIGFwcGx5RmxhZ3MoYXJndiwgb3B0aW9ucylcbiAgcmV0dXJuIG9wdGlvbnNcbn1cblxuZnVuY3Rpb24gYXBwbHlGbGFncyhhcmd2OiBzdHJpbmdbXSwgb3B0aW9uczogT3B0aW9ucyk6IHZvaWQge1xuICBjb25zdCBuZXh0ID0gKGluZGV4OiBudW1iZXIsIGZsYWc6IHN0cmluZyk6IHN0cmluZyA9PiB7XG4gICAgY29uc3QgdmFsdWUgPSBhcmd2W2luZGV4ICsgMV1cbiAgICBpZiAodmFsdWUgPT09IHVuZGVmaW5lZCB8fCB2YWx1ZS5zdGFydHNXaXRoKCctJykpIHRocm93IG5ldyBFcnJvcihgTWlzc2luZyB2YWx1ZSBmb3IgJHtmbGFnfWApXG4gICAgcmV0dXJuIHZhbHVlXG4gIH1cblxuICBmb3IgKGxldCBpID0gMDsgaSA8IGFyZ3YubGVuZ3RoOyBpKyspIHtcbiAgICBjb25zdCBhcmcgPSBhcmd2W2ldXG4gICAgc3dpdGNoIChhcmcpIHtcbiAgICAgIGNhc2UgJy11JzpcbiAgICAgIGNhc2UgJy0tdXNlcm5hbWUnOlxuICAgICAgICBvcHRpb25zLnVzZXJuYW1lID0gbmV4dChpLCBhcmcpXG4gICAgICAgIGkrK1xuICAgICAgICBicmVha1xuICAgICAgY2FzZSAnLXAnOlxuICAgICAgY2FzZSAnLS1wYXNzd29yZC1wYXJhbWV0ZXInOlxuICAgICAgICBvcHRpb25zLnBhc3N3b3JkUGFyYW1ldGVyID0gbmV4dChpLCBhcmcpXG4gICAgICAgIGkrK1xuICAgICAgICBicmVha1xuICAgICAgY2FzZSAnLXQnOlxuICAgICAgY2FzZSAnLS10dGwnOlxuICAgICAgICBvcHRpb25zLnR0bCA9IG5leHQoaSwgYXJnKVxuICAgICAgICBpKytcbiAgICAgICAgYnJlYWtcbiAgICAgIGNhc2UgJy1zJzpcbiAgICAgIGNhc2UgJy0tc3RhY2snOlxuICAgICAgICBvcHRpb25zLnN0YWNrTmFtZXMucHVzaChuZXh0KGksIGFyZykpXG4gICAgICAgIGkrK1xuICAgICAgICBicmVha1xuICAgICAgY2FzZSAnLXonOlxuICAgICAgY2FzZSAnLS16b25lJzpcbiAgICAgICAgb3B0aW9ucy56b25lTmFtZXMucHVzaChuZXh0KGksIGFyZykpXG4gICAgICAgIGkrK1xuICAgICAgICBicmVha1xuICAgICAgY2FzZSAnLS1wcnVuZSc6XG4gICAgICAgIG9wdGlvbnMucHJ1bmUgPSB0cnVlXG4gICAgICAgIGJyZWFrXG4gICAgICBjYXNlICctLWZvcmNlLXBydW5lJzpcbiAgICAgICAgb3B0aW9ucy5wcnVuZSA9IHRydWVcbiAgICAgICAgb3B0aW9ucy5mb3JjZVBydW5lID0gdHJ1ZVxuICAgICAgICBicmVha1xuICAgICAgY2FzZSAnLS1tYXgtcHJ1bmUnOiB7XG4gICAgICAgIGNvbnN0IHJhdyA9IG5leHQoaSwgYXJnKVxuICAgICAgICBjb25zdCBwYXJzZWQgPSBOdW1iZXIocmF3KVxuICAgICAgICAvLyBOdW1iZXIoJ2FiYycpIGlzIE5hTiwgYW5kIGBvcnBoYW5zLmxlbmd0aCA+IE5hTmAgaXMgZmFsc2Ug4oCUIGFuIHVudmFsaWRhdGVkIHZhbHVlIGhlcmVcbiAgICAgICAgLy8gd291bGQgcXVpZXRseSByZW1vdmUgdGhlIGNhcCByYXRoZXIgdGhhbiB0aWdodGVuIGl0LlxuICAgICAgICBpZiAoIU51bWJlci5pc0ludGVnZXIocGFyc2VkKSB8fCBwYXJzZWQgPCAwKSB0aHJvdyBuZXcgRXJyb3IoYC0tbWF4LXBydW5lIG5lZWRzIGEgbm9uLW5lZ2F0aXZlIGludGVnZXIsIGdvdDogJHtyYXd9YClcbiAgICAgICAgb3B0aW9ucy5tYXhQcnVuZSA9IHBhcnNlZFxuICAgICAgICBpKytcbiAgICAgICAgYnJlYWtcbiAgICAgIH1cbiAgICAgIGNhc2UgJy1uJzpcbiAgICAgIGNhc2UgJy0tZHJ5LXJ1bic6XG4gICAgICAgIG9wdGlvbnMuZHJ5UnVuID0gdHJ1ZVxuICAgICAgICBicmVha1xuICAgICAgY2FzZSAnLWgnOlxuICAgICAgY2FzZSAnLS1oZWxwJzpcbiAgICAgICAgY29uc29sZS5sb2coVVNBR0UpXG4gICAgICAgIHByb2Nlc3MuZXhpdCgwKVxuICAgICAgICBicmVha1xuICAgICAgY2FzZSAnLVYnOlxuICAgICAgY2FzZSAnLS12ZXJzaW9uJzpcbiAgICAgICAgY29uc29sZS5sb2cocmVxdWlyZSgnLi4vcGFja2FnZS5qc29uJykudmVyc2lvbilcbiAgICAgICAgcHJvY2Vzcy5leGl0KDApXG4gICAgICAgIGJyZWFrXG4gICAgICBkZWZhdWx0OlxuICAgICAgICB0aHJvdyBuZXcgRXJyb3IoYFVua25vd24gb3B0aW9uOiAke2FyZ31gKVxuICAgIH1cbiAgfVxufVxuXG5hc3luYyBmdW5jdGlvbiBjbG91ZG5zUmVzdENhbGwoXG4gIGNsb3VkbnNVc2VybmFtZTogc3RyaW5nLFxuICBjbG91ZG5zUGFzc3dvcmQ6IHN0cmluZyxcbiAgbWV0aG9kOiBzdHJpbmcsXG4gIHJlbGF0aXZlVXJsOiBzdHJpbmcsXG4gIHF1ZXJ5T3B0aW9uczogYW55XG4pOiBQcm9taXNlPENsb3VkbnNSZXN0Q2FsbFJlc3BvbnNlPiB7XG4gIGNvbnN0IGZ1bGxVcmwgPVxuICAgICdodHRwczovL2FwaS5jbG91ZG5zLm5ldCcgK1xuICAgIHJlbGF0aXZlVXJsICtcbiAgICAnPycgK1xuICAgIHF1ZXJ5c3RyaW5nLnN0cmluZ2lmeShcbiAgICAgIE9iamVjdC5hc3NpZ24oXG4gICAgICAgIHtcbiAgICAgICAgICAnc3ViLWF1dGgtdXNlcic6IGNsb3VkbnNVc2VybmFtZSxcbiAgICAgICAgICAnYXV0aC1wYXNzd29yZCc6IGNsb3VkbnNQYXNzd29yZCxcbiAgICAgICAgfSxcbiAgICAgICAgcXVlcnlPcHRpb25zIHx8IHt9XG4gICAgICApXG4gICAgKVxuXG4gIGNvbnN0IHJlc3BvbnNlID0gYXdhaXQgZmV0Y2goZnVsbFVybCwge1xuICAgIG1ldGhvZDogbWV0aG9kLFxuICAgIGhlYWRlcnM6IHtcbiAgICAgICdDb250ZW50LVR5cGUnOiAnYXBwbGljYXRpb24vanNvbicsXG4gICAgICBBY2NlcHQ6ICdhcHBsaWNhdGlvbi9qc29uJyxcbiAgICB9LFxuICB9KVxuICBpZiAoIXJlc3BvbnNlLm9rKSB7XG4gICAgY29uc3QgZXJyb3JUZXh0ID0gYXdhaXQgcmVzcG9uc2UudGV4dCgpXG4gICAgY29uc29sZS5lcnJvcignSFRUUCBFcnJvcicsIHJlc3BvbnNlLnN0YXR1cywgcmVzcG9uc2Uuc3RhdHVzVGV4dCwgZXJyb3JUZXh0KVxuICAgIHRocm93IG5ldyBFcnJvcihlcnJvclRleHQpXG4gIH1cbiAgcmV0dXJuIChhd2FpdCByZXNwb25zZS5qc29uKCkpIGFzIENsb3VkbnNSZXN0Q2FsbFJlc3BvbnNlXG59XG5cbi8qKlxuICogQ2xvdUROUyByZXBvcnRzIGZhaWx1cmVzIGluIHRoZSBib2R5IHdpdGggSFRUUCAyMDAsIHNvIGEgY2FsbCBpcyBvbmx5IHN1Y2Nlc3NmdWwgaWYgaXQgc2F5cyBzby5cbiAqXG4gKiBUcmVhdGluZyBcIm5vdCB0aGUgc3RyaW5nIEZhaWxlZFwiIGFzIHN1Y2Nlc3MgaXMgaG93IGEgcmVqZWN0ZWQgd3JpdGUgZ2V0cyByZXBvcnRlZCBhcyBkb25lIOKAlFxuICogY2hlY2tlZCBwb3NpdGl2ZWx5IGhlcmUgaW5zdGVhZC5cbiAqL1xuZnVuY3Rpb24gYXNzZXJ0U3VjY2VzcyhyZXN1bHQ6IGFueSwgd2hhdDogc3RyaW5nKTogdm9pZCB7XG4gIGNvbnN0IHN0YXR1cyA9IHJlc3VsdD8uc3RhdHVzXG4gIGlmIChzdGF0dXMgPT09ICdTdWNjZXNzJyB8fCBzdGF0dXMgPT09IDEgfHwgc3RhdHVzID09PSAnMScpIHJldHVyblxuICB0aHJvdyBuZXcgRXJyb3IoYCR7d2hhdH0gZmFpbGVkOiAke3Jlc3VsdD8uc3RhdHVzRGVzY3JpcHRpb24gfHwgcmVzdWx0Py5zdGF0dXNNZXNzYWdlIHx8IEpTT04uc3RyaW5naWZ5KHJlc3VsdCl9YClcbn1cblxuLyoqXG4gKiBUaGUgQ2xvdUROUyB6b25lIGEgcmVjb3JkIG5hbWUgYmVsb25ncyB0bywgYW5kIGl0cyBob3N0IG5hbWUgd2l0aGluIHRoYXQgem9uZS5cbiAqXG4gKiBUaGUgbW9zdCBzcGVjaWZpYyB6b25lIHRoZSBhY2NvdW50IGhvbGRzIHdpbnMsIHRoZSB3YXkgRE5TIGRlbGVnYXRpb24gZG9lczogd2l0aCBib3RoIGV4YW1wbGUub3JnXG4gKiBhbmQgYSBkZWxlZ2F0ZWQgZGV2LmV4YW1wbGUub3JnLCB3d3cuZGV2LmV4YW1wbGUub3JnIGdvZXMgaW50byBkZXYuZXhhbXBsZS5vcmcsIGJlY2F1c2UgYSByZWNvcmRcbiAqIHdyaXR0ZW4gaW50byBleGFtcGxlLm9yZyB1bmRlciB0aGF0IG5hbWUgaXMgbmV2ZXIgc2VydmVkIG9uY2UgdGhlIHN1YmRvbWFpbiBpcyBkZWxlZ2F0ZWQuIENoZWNrZWRcbiAqIGZyb20gdGhlIGZ1bGwgbmFtZSBkb3duIHRvIHR3byBsYWJlbHMsIHNvIGEgbmFtZSB0aGF0IGlzIGl0c2VsZiBhIHpvbmUgZ2V0cyB0aGUgYXBleCAoZW1wdHkgaG9zdCkuXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBhdXRvRGV0ZWN0Q2xvdWRuc0hvc3RBbmRab25lKGNsb3VkbnNVc2VybmFtZTogc3RyaW5nLCBjbG91ZG5zUGFzc3dvcmQ6IHN0cmluZywgbmFtZTogc3RyaW5nLCB6b25lQ2FjaGU6IGFueSkge1xuICBjb25zdCBuYW1lUGFydHMgPSBuYW1lLnNwbGl0KCcuJylcbiAgZm9yIChsZXQgem9uZUxhYmVscyA9IG5hbWVQYXJ0cy5sZW5ndGg7IHpvbmVMYWJlbHMgPj0gMjsgem9uZUxhYmVscy0tKSB7XG4gICAgY29uc3Qgem9uZU5hbWUgPSBuYW1lUGFydHMuc2xpY2UobmFtZVBhcnRzLmxlbmd0aCAtIHpvbmVMYWJlbHMpLmpvaW4oJy4nKVxuICAgIGNvbnN0IHpvbmVSZXNwb25zZSA9XG4gICAgICB6b25lQ2FjaGVbem9uZU5hbWVdIHx8XG4gICAgICAoYXdhaXQgY2xvdWRuc1Jlc3RDYWxsKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCAnR0VUJywgJy9kbnMvZ2V0LXpvbmUtaW5mby5qc29uJywge1xuICAgICAgICAnZG9tYWluLW5hbWUnOiB6b25lTmFtZSxcbiAgICAgIH0pKVxuICAgIHpvbmVDYWNoZVt6b25lTmFtZV0gPSB6b25lUmVzcG9uc2VcbiAgICBpZiAoem9uZVJlc3BvbnNlLnN0YXR1cyA9PT0gJzEnKSB7XG4gICAgICByZXR1cm4ge1xuICAgICAgICBob3N0TmFtZTogbmFtZVBhcnRzLnNsaWNlKDAsIG5hbWVQYXJ0cy5sZW5ndGggLSB6b25lTGFiZWxzKS5qb2luKCcuJyksXG4gICAgICAgIHpvbmVOYW1lOiB6b25lTmFtZSxcbiAgICAgIH1cbiAgICB9XG4gIH1cbiAgdGhyb3cgbmV3IEVycm9yKCdab25lIE5vdCBGb3VuZDogJyArIG5hbWUpXG59XG5cbi8qKlxuICogRXZlcnkgcmVjb3JkIGluIGEgem9uZSwgbm90ZXMgaW5jbHVkZWQuIEFsc28gdGhlIGJhc2lzIGZvciBmaW5kaW5nIG9ycGhhbnMuXG4gKlxuICogQ2FjaGVkIHBlciBydW46IGxvb2tpbmcgYSByZWNvcmQgdXAgYW5kIHRoZW4gdmVyaWZ5aW5nIGl0IHVzZWQgdG8gY29zdCB0d28gd2hvbGUtem9uZSBjYWxscyBlYWNoLFxuICogc28gdHdlbnR5IGV4cG9ydHMgbWVhbnQgZm9ydHkgbGlzdGluZ3MgYWdhaW5zdCBhbiBBUEkgdGhhdCByYXRlIGxpbWl0cy4gQW55IHdyaXRlIGludmFsaWRhdGVzIHRoZVxuICogem9uZSwgYW5kIHZlcmlmaWNhdGlvbiBhbHdheXMgcmVhZHMgZnJlc2gsIHNvIGEgY2FjaGVkIGxpc3RpbmcgaXMgbmV2ZXIgdXNlZCB0byBqdWRnZSBzb21ldGhpbmdcbiAqIHRoYXQgaGFzIGp1c3QgY2hhbmdlZC5cbiAqL1xuY29uc3Qgem9uZVJlY29yZHNDYWNoZSA9IG5ldyBNYXA8c3RyaW5nLCBDbG91ZG5zUmVjb3JkW10+KClcblxuYXN5bmMgZnVuY3Rpb24gbGlzdFpvbmVSZWNvcmRzKGNsb3VkbnNVc2VybmFtZTogc3RyaW5nLCBjbG91ZG5zUGFzc3dvcmQ6IHN0cmluZywgem9uZU5hbWU6IHN0cmluZywgZnJlc2ggPSBmYWxzZSk6IFByb21pc2U8Q2xvdWRuc1JlY29yZFtdPiB7XG4gIGlmICghZnJlc2gpIHtcbiAgICBjb25zdCBjYWNoZWQgPSB6b25lUmVjb3Jkc0NhY2hlLmdldCh6b25lTmFtZSlcbiAgICBpZiAoY2FjaGVkKSByZXR1cm4gY2FjaGVkXG4gIH1cbiAgY29uc3QgcmVzcG9uc2UgPSBhd2FpdCBjbG91ZG5zUmVzdENhbGwoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsICdHRVQnLCAnL2Rucy9yZWNvcmRzLmpzb24nLCB7XG4gICAgJ2RvbWFpbi1uYW1lJzogem9uZU5hbWUsXG4gICAgJ2luY2x1ZGUtbm90ZXMnOiAnMScsXG4gIH0pXG4gIC8vIEFuIGVtcHR5IHpvbmUgY29tZXMgYmFjayBhcyBhbiBlbXB0eSBhcnJheSByYXRoZXIgdGhhbiBhbiBlbXB0eSBvYmplY3QuXG4gIGNvbnN0IHJlY29yZHMgPSAhcmVzcG9uc2UgfHwgQXJyYXkuaXNBcnJheShyZXNwb25zZSkgPyBbXSA6IChPYmplY3QudmFsdWVzKHJlc3BvbnNlKSBhcyBDbG91ZG5zUmVjb3JkW10pXG4gIHpvbmVSZWNvcmRzQ2FjaGUuc2V0KHpvbmVOYW1lLCByZWNvcmRzKVxuICByZXR1cm4gcmVjb3Jkc1xufVxuXG5mdW5jdGlvbiBvd25lcnNoaXBOb3RlKHN0YWNrTmFtZTogc3RyaW5nLCBleHBvcnROYW1lOiBzdHJpbmcpOiBzdHJpbmcge1xuICByZXR1cm4gYCR7Tk9URV9NQVJLRVJ9IHN0YWNrPSR7c3RhY2tOYW1lfSBleHBvcnQ9JHtleHBvcnROYW1lfWBcbn1cblxuLyoqIFRoZSBzdGFjayBuYW1lZCBpbiBhIHJlY29yZCdzIG5vdGUsIG9yIHVuZGVmaW5lZCB3aGVuIHRoZSByZWNvcmQgaXMgbm90IG91cnMuICovXG5mdW5jdGlvbiBub3RlU3RhY2tOYW1lKHJlY29yZDogQ2xvdWRuc1JlY29yZCk6IHN0cmluZyB8IHVuZGVmaW5lZCB7XG4gIGlmICghcmVjb3JkLm5vdGUgfHwgcmVjb3JkLm5vdGUuaW5kZXhPZihOT1RFX01BUktFUikgPT09IC0xKSByZXR1cm4gdW5kZWZpbmVkXG4gIGNvbnN0IG1hdGNoID0gL3N0YWNrPShcXFMrKS8uZXhlYyhyZWNvcmQubm90ZSlcbiAgcmV0dXJuIG1hdGNoID8gbWF0Y2hbMV0gOiAnJ1xufVxuXG5hc3luYyBmdW5jdGlvbiBzZXRSZWNvcmROb3RlKFxuICBjbG91ZG5zVXNlcm5hbWU6IHN0cmluZyxcbiAgY2xvdWRuc1Bhc3N3b3JkOiBzdHJpbmcsXG4gIHpvbmVOYW1lOiBzdHJpbmcsXG4gIHJlY29yZElkOiBzdHJpbmcsXG4gIG5vdGU6IHN0cmluZyxcbiAgZHJ5UnVuOiBib29sZWFuXG4pOiBQcm9taXNlPHZvaWQ+IHtcbiAgaWYgKGRyeVJ1bikgcmV0dXJuXG4gIGNvbnN0IHJlc3VsdCA9IGF3YWl0IGNsb3VkbnNSZXN0Q2FsbChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgJ1BPU1QnLCAnL2Rucy9zZXQtcmVjb3JkLW5vdGUuanNvbicsIHtcbiAgICAnZG9tYWluLW5hbWUnOiB6b25lTmFtZSxcbiAgICAncmVjb3JkLWlkJzogcmVjb3JkSWQsXG4gICAgbm90ZTogbm90ZSxcbiAgfSlcbiAgYXNzZXJ0U3VjY2VzcyhyZXN1bHQsICdTZXQgcmVjb3JkIG5vdGUnKVxuICB6b25lUmVjb3Jkc0NhY2hlLmRlbGV0ZSh6b25lTmFtZSlcbn1cblxuLyoqIEFuIGV4cG9ydCB0aGlzIHJ1biB3b24ndCB3cml0ZSwgZm9yIGEgcmVhc29uIGEgcGVyc29uIGhhcyB0byByZXNvbHZlLiBPdGhlciBleHBvcnRzIHN0aWxsIHN5bmMuICovXG5leHBvcnQgY2xhc3MgUmVmdXNlZEVycm9yIGV4dGVuZHMgRXJyb3Ige31cblxuLyoqIFdoYXQgb25lIGV4cG9ydCBuZWVkcyBkb25lIHRvIGl0cyByZWNvcmQuICovXG5leHBvcnQgdHlwZSBSZWNvcmRBY3Rpb24gPVxuICB8IHsga2luZDogJ29rJyB8ICdhZG9wdCcgfCAndXBkYXRlJzsgZXhpc3Rpbmc6IENsb3VkbnNSZWNvcmQgfVxuICB8IHsga2luZDogJ2NyZWF0ZScgfVxuICB8IHsga2luZDogJ3JlcGxhY2UnOyByZXBsYWNlZDogQ2xvdWRuc1JlY29yZFtdIH1cbiAgfCB7IGtpbmQ6ICdyZWZ1c2UnOyByZWFzb246IHN0cmluZyB9XG5cbi8qKiBUaGUga2V5IGFuIGV4cG9ydCBjbGFpbXMgYSByZWNvcmQgdW5kZXIsIGluIHBydW5lJ3MgYW5kIHJlcGxhY2UncyBzZW5zZS4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZWNvcmRLZXkoem9uZU5hbWU6IHN0cmluZywgaG9zdE5hbWU6IHN0cmluZywgdHlwZTogc3RyaW5nKTogc3RyaW5nIHtcbiAgcmV0dXJuIGAke3pvbmVOYW1lfXwke2hvc3ROYW1lfXwke3R5cGV9YFxufVxuXG4vKipcbiAqIFdoZXRoZXIgdHdvIHJlY29yZCB0eXBlcyBjYW4ndCBzaGFyZSBhIGhvc3QuIEEgQ05BTUUgY2FuIGhhdmUgbm90aGluZyBiZXNpZGUgaXQsIHNvIGl0IGNvbGxpZGVzXG4gKiB3aXRoIGV2ZXJ5IG90aGVyIHR5cGUsIGFuZCBldmVyeSBvdGhlciB0eXBlIGNvbGxpZGVzIHdpdGggYSBDTkFNRS4gQ2xvdUROUyByZWZ1c2VzIHRvIGFkZCBhIHJlY29yZFxuICogdGhhdCBjb2xsaWRlcyAoXCJUaGUgQUxJQVMgcmVjb3JkIGZvciAuLi4gaXMgY29sbGlkaW5nIHdpdGggdGhlIG5ldyBvbmUgeW91IGFyZSB0cnlpbmcgdG8gYWRkXCIpLlxuICovXG5mdW5jdGlvbiB0eXBlc0NvbGxpZGUoYTogc3RyaW5nLCBiOiBzdHJpbmcpOiBib29sZWFuIHtcbiAgcmV0dXJuIGEgIT09IGIgJiYgKGEgPT09ICdDTkFNRScgfHwgYiA9PT0gJ0NOQU1FJylcbn1cblxuLyoqXG4gKiBEZWNpZGVzIHdoYXQgYW4gZXhwb3J0IG5lZWRzLCBmcm9tIHRoZSB6b25lJ3MgcmVjb3JkcyBhcyB0aGV5IGFyZSBub3cuIFB1cmUsIHNvIGl0IGNhbiBiZSB0ZXN0ZWRcbiAqIHdpdGhvdXQgQ2xvdUROUy5cbiAqXG4gKiBgd2FudGVkYCBob2xkcyB0aGUgcmVjb3JkIGtleXMgZXZlcnkgZXhwb3J0IGluIHRoaXMgcnVuIGNsYWltcy4gQSByZWNvcmQgb2YgYW5vdGhlciB0eXBlIGF0IHRoZVxuICogc2FtZSBob3N0IGlzIHJlcGxhY2VkIG9ubHkgd2hlbiB0aGlzIHRvb2wgd3JvdGUgaXQgKGl0cyBub3RlKSBmb3IgdGhlIHNhbWUgc3RhY2ssIGFuZCBubyBleHBvcnQgaW5cbiAqIHRoZSBydW4gc3RpbGwgY2xhaW1zIGl0OiB0aGF0IGlzIGFuIGV4cG9ydCB0aGF0IGNoYW5nZWQgdHlwZSwgc3VjaCBhcyBBTElBUyB0byBDTkFNRS4gQSByZWNvcmQgYWRkZWQgYnkgaGFuZCwgb3Igb25lIGFub3RoZXJcbiAqIGV4cG9ydCBzdGlsbCB3YW50cywgaXMgbmV2ZXIgdG91Y2hlZDsgdGhlIGV4cG9ydCBpcyByZWZ1c2VkIGluc3RlYWQsIHNvIGEgcGVyc29uIGNhbiBzb3J0IGl0IG91dC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHBsYW5SZWNvcmQocmVjb3JkczogQ2xvdWRuc1JlY29yZFtdLCBkZXNpcmVkOiBEZXNpcmVkUmVjb3JkLCB0dGxWYWx1ZTogc3RyaW5nLCB3YW50ZWQ6IFNldDxzdHJpbmc+KTogUmVjb3JkQWN0aW9uIHtcbiAgY29uc3QgeyB6b25lTmFtZSwgaG9zdE5hbWUsIHR5cGUsIHZhbHVlIH0gPSBkZXNpcmVkXG4gIGNvbnN0IG5hbWUgPSBob3N0TmFtZSA/IGAke2hvc3ROYW1lfS4ke3pvbmVOYW1lfWAgOiB6b25lTmFtZVxuXG4gIGlmICh0eXBlID09PSAnQ05BTUUnICYmICFob3N0TmFtZSkge1xuICAgIHJldHVybiB7IGtpbmQ6ICdyZWZ1c2UnLCByZWFzb246IGAke25hbWV9IGlzIHRoZSB6b25lIGFwZXgsIHdoZXJlIGEgQ05BTUUgY2FuJ3QgZ28gKHRoZSBhcGV4IGhhcyBTT0EgYW5kIE5TIHJlY29yZHMpOyBleHBvcnQgYW4gQUxJQVMgdGhlcmVgIH1cbiAgfVxuXG4gIC8qKlxuICAgKiBNYXRjaCBvbiBob3N0IGFuZCB0eXBlIGFjcm9zcyB0aGUgd2hvbGUgem9uZSByYXRoZXIgdGhhbiB0cnVzdGluZyBhIGZpbHRlcmVkIHF1ZXJ5J3MgZmlyc3RcbiAgICogZW50cnkuIFRha2luZyB3aGljaGV2ZXIgcmVjb3JkIGhhcHBlbmVkIHRvIGNvbWUgYmFjayBmaXJzdCBtZWFudCB0aGF0IGEgaG9zdCB3aXRoIG1vcmUgdGhhbiBvbmVcbiAgICogcmVjb3JkIG9mIGEgdHlwZSBoYWQgb25lIG9mIHRoZW0gdXBkYXRlZCBhdCByYW5kb20gd2hpbGUgdGhlIG90aGVyIGtlcHQgc2VydmluZyB0cmFmZmljLlxuICAgKi9cbiAgY29uc3QgbWF0Y2hpbmcgPSByZWNvcmRzLmZpbHRlcigocmVjb3JkKSA9PiByZWNvcmQuaG9zdCA9PT0gaG9zdE5hbWUgJiYgcmVjb3JkLnR5cGUgPT09IHR5cGUpXG4gIGlmIChtYXRjaGluZy5sZW5ndGggPiAxKSB7XG4gICAgY29uc29sZS53YXJuKCdXQVJOJywgbmFtZSwgdHlwZSwgJ2hhcycsIG1hdGNoaW5nLmxlbmd0aCwgJ3JlY29yZHM7IHVwZGF0aW5nIHRoZSBmaXJzdCBhbmQgbGVhdmluZyB0aGUgcmVzdCcpXG4gIH1cbiAgY29uc3QgZXhpc3RpbmcgPSBtYXRjaGluZ1swXVxuICBpZiAoZXhpc3RpbmcpIHtcbiAgICBpZiAoZXhpc3RpbmcucmVjb3JkID09PSB2YWx1ZSAmJiBTdHJpbmcoZXhpc3RpbmcudHRsKSA9PT0gU3RyaW5nKHR0bFZhbHVlKSAmJiBzYW1lUHJpb3JpdHkoZXhpc3RpbmcsIGRlc2lyZWQpKSB7XG4gICAgICAvLyBBZG9wdHMgcmVjb3JkcyBjcmVhdGVkIGJlZm9yZSBvd25lcnNoaXAgbm90ZXMgZXhpc3RlZCwgYW5kIHJlcGFpcnMgYSBub3RlIHRoYXQgZHJpZnRlZC5cbiAgICAgIHJldHVybiB7IGtpbmQ6IGV4aXN0aW5nLm5vdGUgPT09IG93bmVyc2hpcE5vdGUoZGVzaXJlZC5zdGFja05hbWUsIGRlc2lyZWQuZXhwb3J0TmFtZSkgPyAnb2snIDogJ2Fkb3B0JywgZXhpc3RpbmcgfVxuICAgIH1cbiAgICByZXR1cm4geyBraW5kOiAndXBkYXRlJywgZXhpc3RpbmcgfVxuICB9XG5cbiAgY29uc3QgY29sbGlkaW5nID0gcmVjb3Jkcy5maWx0ZXIoKHJlY29yZCkgPT4gcmVjb3JkLmhvc3QgPT09IGhvc3ROYW1lICYmIHR5cGVzQ29sbGlkZShyZWNvcmQudHlwZSwgdHlwZSkpXG4gIGlmICghY29sbGlkaW5nLmxlbmd0aCkgcmV0dXJuIHsga2luZDogJ2NyZWF0ZScgfVxuXG4gIGNvbnN0IGJ5SGFuZCA9IGNvbGxpZGluZy5maWx0ZXIoKHJlY29yZCkgPT4gbm90ZVN0YWNrTmFtZShyZWNvcmQpID09PSB1bmRlZmluZWQpXG4gIGlmIChieUhhbmQubGVuZ3RoKSB7XG4gICAgcmV0dXJuIHtcbiAgICAgIGtpbmQ6ICdyZWZ1c2UnLFxuICAgICAgcmVhc29uOiBgJHtuYW1lfSBoYXMgJHtkZXNjcmliZShieUhhbmQpfSB3aXRob3V0IHRoaXMgdG9vbCdzIG5vdGUsIHNvIGl0IHdhcyBhZGRlZCBieSBoYW5kOyByZW1vdmUgaXQgYnkgaGFuZCB0byBsZXQgdGhlICR7dHlwZX0gaW5gLFxuICAgIH1cbiAgfVxuICAvKipcbiAgICogT25seSB0aGUgZXhwb3J0J3Mgb3duIHN0YWNrIGNhbiBnaXZlIGEgcmVjb3JkIHVwLiBBIHJ1biB3aXRoIC0tc3RhY2sgc2VlcyBubyBvdGhlciBzdGFjaydzXG4gICAqIGV4cG9ydHMsIHNvIGEgcmVjb3JkIGFub3RoZXIgc3RhY2sgd3JvdGUgbWF5IHN0aWxsIGJlIGNsYWltZWQgdGhlcmUgZXZlbiB0aG91Z2ggbm90aGluZyBpbiB0aGlzXG4gICAqIHJ1biBjbGFpbXMgaXQ6IHRoZSBub3RlIHByb3ZlcyB0aGUgdG9vbCB3cm90ZSBpdCwgbm90IHRoYXQgaXRzIGV4cG9ydCBpcyBnb25lLlxuICAgKi9cbiAgY29uc3Qgb3RoZXJTdGFjayA9IGNvbGxpZGluZy5maWx0ZXIoKHJlY29yZCkgPT4gbm90ZVN0YWNrTmFtZShyZWNvcmQpICE9PSBkZXNpcmVkLnN0YWNrTmFtZSlcbiAgaWYgKG90aGVyU3RhY2subGVuZ3RoKSB7XG4gICAgY29uc3Qgc3RhY2tzID0gWy4uLm5ldyBTZXQob3RoZXJTdGFjay5tYXAoKHJlY29yZCkgPT4gbm90ZVN0YWNrTmFtZShyZWNvcmQpIHx8ICcodW5rbm93biknKSldLmpvaW4oJywgJylcbiAgICByZXR1cm4ge1xuICAgICAga2luZDogJ3JlZnVzZScsXG4gICAgICByZWFzb246IGAke25hbWV9ICR7dHlwZX0gY29sbGlkZXMgd2l0aCAke2Rlc2NyaWJlKG90aGVyU3RhY2spfSBmcm9tIHN0YWNrICR7c3RhY2tzfTsgcmVtb3ZlIHRoYXQgZXhwb3J0IHRoZXJlLCBhbmQgaXRzIHJlY29yZCAod2l0aCAtLXBydW5lKSwgZmlyc3RgLFxuICAgIH1cbiAgfVxuICBjb25zdCBzdGlsbFdhbnRlZCA9IGNvbGxpZGluZy5maWx0ZXIoKHJlY29yZCkgPT4gd2FudGVkLmhhcyhyZWNvcmRLZXkoem9uZU5hbWUsIHJlY29yZC5ob3N0LCByZWNvcmQudHlwZSkpKVxuICBpZiAoc3RpbGxXYW50ZWQubGVuZ3RoKSB7XG4gICAgcmV0dXJuIHsga2luZDogJ3JlZnVzZScsIHJlYXNvbjogYCR7bmFtZX0gJHt0eXBlfSBjb2xsaWRlcyB3aXRoICR7ZGVzY3JpYmUoc3RpbGxXYW50ZWQpfSwgd2hpY2ggYW5vdGhlciBleHBvcnQgc3RpbGwgY2xhaW1zYCB9XG4gIH1cbiAgcmV0dXJuIHsga2luZDogJ3JlcGxhY2UnLCByZXBsYWNlZDogY29sbGlkaW5nIH1cbn1cblxuZnVuY3Rpb24gZGVzY3JpYmUocmVjb3JkczogQ2xvdWRuc1JlY29yZFtdKTogc3RyaW5nIHtcbiAgcmV0dXJuIHJlY29yZHMubWFwKChyZWNvcmQpID0+IGAke3JlY29yZC50eXBlfSAke3JlY29yZC5yZWNvcmR9YCkuam9pbignLCAnKVxufVxuXG4vKiogV3JpdGVzIHdoYXQgcGxhblJlY29yZCBkZWNpZGVkLiBUaHJvd3Mgd2hlbiB0aGUgZXhwb3J0IGlzIHJlZnVzZWQgb3IgYSB3cml0ZSBmYWlscy4gKi9cbmFzeW5jIGZ1bmN0aW9uIGNyZWF0ZU9yVXBkYXRlQ2xvdWRuc1Jlc291cmNlKFxuICBjbG91ZG5zVXNlcm5hbWU6IHN0cmluZyxcbiAgY2xvdWRuc1Bhc3N3b3JkOiBzdHJpbmcsXG4gIGRlc2lyZWQ6IERlc2lyZWRSZWNvcmQsXG4gIHR0bFZhbHVlOiBzdHJpbmcsXG4gIHdhbnRlZDogU2V0PHN0cmluZz4sXG4gIGRyeVJ1bjogYm9vbGVhblxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHsgem9uZU5hbWUsIGhvc3ROYW1lLCB0eXBlLCB2YWx1ZSB9ID0gZGVzaXJlZFxuICBjb25zdCBuYW1lID0gaG9zdE5hbWUgPyBgJHtob3N0TmFtZX0uJHt6b25lTmFtZX1gIDogem9uZU5hbWVcbiAgY29uc3Qgbm90ZSA9IG93bmVyc2hpcE5vdGUoZGVzaXJlZC5zdGFja05hbWUsIGRlc2lyZWQuZXhwb3J0TmFtZSlcbiAgY29uc3QgcmVjb3JkcyA9IGF3YWl0IGxpc3Rab25lUmVjb3JkcyhjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgem9uZU5hbWUpXG4gIGNvbnN0IGFjdGlvbiA9IHBsYW5SZWNvcmQocmVjb3JkcywgZGVzaXJlZCwgdHRsVmFsdWUsIHdhbnRlZClcblxuICBzd2l0Y2ggKGFjdGlvbi5raW5kKSB7XG4gICAgY2FzZSAncmVmdXNlJzpcbiAgICAgIGNvbnNvbGUubG9nKCdSRUZVU0UnLCBuYW1lLCB0eXBlLCB2YWx1ZSwgJ1pPTkUnLCB6b25lTmFtZSwgJ0hPU1QnLCBob3N0TmFtZSlcbiAgICAgIHRocm93IG5ldyBSZWZ1c2VkRXJyb3IoYWN0aW9uLnJlYXNvbilcblxuICAgIGNhc2UgJ29rJzpcbiAgICAgIGNvbnNvbGUubG9nKCdPSycsIG5hbWUsIHR5cGUsIHR0bFZhbHVlLCB2YWx1ZSwgJ1pPTkUnLCB6b25lTmFtZSwgJ0hPU1QnLCBob3N0TmFtZSlcbiAgICAgIHJldHVyblxuXG4gICAgY2FzZSAnYWRvcHQnOlxuICAgICAgY29uc29sZS5sb2coJ0FET1BUJywgbmFtZSwgdHlwZSwgdHRsVmFsdWUsIHZhbHVlLCAnWk9ORScsIHpvbmVOYW1lLCAnSE9TVCcsIGhvc3ROYW1lKVxuICAgICAgYXdhaXQgc2V0UmVjb3JkTm90ZShjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgem9uZU5hbWUsIGFjdGlvbi5leGlzdGluZy5pZCwgbm90ZSwgZHJ5UnVuKVxuICAgICAgcmV0dXJuXG5cbiAgICBjYXNlICd1cGRhdGUnOiB7XG4gICAgICBjb25zb2xlLmxvZygnVVBEQVRFJywgbmFtZSwgdHlwZSwgdHRsVmFsdWUsIHZhbHVlLCAnWk9ORScsIHpvbmVOYW1lLCAnSE9TVCcsIGhvc3ROYW1lKVxuICAgICAgaWYgKGRyeVJ1bikgcmV0dXJuXG4gICAgICAvLyBtb2QtcmVjb3JkIGNoYW5nZXMgdGhlIHZhbHVlLCBUVEwgYW5kIHByaW9yaXR5IG9ubHk6IGdpdmVuIGFub3RoZXIgcmVjb3JkLXR5cGUsIGl0IGFuc3dlcnNcbiAgICAgIC8vIFN1Y2Nlc3MgYW5kIGtlZXBzIHRoZSBvbGQgdHlwZS4gQSB0eXBlIGNoYW5nZSBpcyBhIHJlcGxhY2UuXG4gICAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBjbG91ZG5zUmVzdENhbGwoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsICdQT1NUJywgJy9kbnMvbW9kLXJlY29yZC5qc29uJywge1xuICAgICAgICAnZG9tYWluLW5hbWUnOiB6b25lTmFtZSxcbiAgICAgICAgJ3JlY29yZC1pZCc6IGFjdGlvbi5leGlzdGluZy5pZCxcbiAgICAgICAgaG9zdDogaG9zdE5hbWUsXG4gICAgICAgICdyZWNvcmQtdHlwZSc6IHR5cGUsXG4gICAgICAgIHJlY29yZDogdmFsdWUsXG4gICAgICAgIHR0bDogdHRsVmFsdWUsXG4gICAgICAgIC4uLihkZXNpcmVkLnByaW9yaXR5ICE9PSB1bmRlZmluZWQgPyB7IHByaW9yaXR5OiBkZXNpcmVkLnByaW9yaXR5IH0gOiB7fSksXG4gICAgICB9KVxuICAgICAgYXNzZXJ0U3VjY2VzcyhyZXN1bHQsICdNb2RpZnkgcmVjb3JkJylcbiAgICAgIGF3YWl0IHNldFJlY29yZE5vdGUoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsIHpvbmVOYW1lLCBhY3Rpb24uZXhpc3RpbmcuaWQsIG5vdGUsIGRyeVJ1bilcbiAgICAgIGF3YWl0IHZlcmlmeVJlY29yZChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgZGVzaXJlZCwgdHRsVmFsdWUpXG4gICAgICByZXR1cm5cbiAgICB9XG5cbiAgICBjYXNlICdjcmVhdGUnOlxuICAgICAgY29uc29sZS5sb2coJ0NSRUFURScsIG5hbWUsIHR5cGUsIHR0bFZhbHVlLCB2YWx1ZSwgJ1pPTkUnLCB6b25lTmFtZSwgJ0hPU1QnLCBob3N0TmFtZSlcbiAgICAgIGlmIChkcnlSdW4pIHJldHVyblxuICAgICAgYXdhaXQgYWRkUmVjb3JkKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCBkZXNpcmVkLCB0dGxWYWx1ZSwgbm90ZSlcbiAgICAgIGF3YWl0IHZlcmlmeVJlY29yZChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgZGVzaXJlZCwgdHRsVmFsdWUpXG4gICAgICByZXR1cm5cblxuICAgIGNhc2UgJ3JlcGxhY2UnOlxuICAgICAgY29uc29sZS5sb2coJ1JFUExBQ0UnLCBuYW1lLCBkZXNjcmliZShhY3Rpb24ucmVwbGFjZWQpLCAnLT4nLCB0eXBlLCB0dGxWYWx1ZSwgdmFsdWUsICdaT05FJywgem9uZU5hbWUsICdIT1NUJywgaG9zdE5hbWUpXG4gICAgICBpZiAoZHJ5UnVuKSByZXR1cm5cbiAgICAgIGF3YWl0IHJlcGxhY2VSZWNvcmRzKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCBkZXNpcmVkLCB0dGxWYWx1ZSwgbm90ZSwgYWN0aW9uLnJlcGxhY2VkKVxuICAgICAgcmV0dXJuXG4gIH1cbn1cblxuLyoqXG4gKiBXcml0ZXMgZXZlcnkgZXhwb3J0J3MgcmVjb3JkLiBBIHJlZnVzZWQgZXhwb3J0IChhIENOQU1FIGF0IGFuIGFwZXgsIG9yIG9uZSBibG9ja2VkIGJ5IGEgcmVjb3JkXG4gKiBhZGRlZCBieSBoYW5kKSBkb2Vzbid0IHN0b3AgdGhlIG90aGVycywgd2hpY2ggc3RpbGwgc3luYzsgdGhlIHJ1biBmYWlscyBhdCB0aGUgZW5kLCBiZWZvcmVcbiAqIHBydW5pbmcsIHNvIHRoZSBkZXBsb3kgc2hvd3MgaXQuIEFueSBvdGhlciBlcnJvciBzdG9wcyB0aGUgcnVuIGF0IG9uY2UsIGFzIGJlZm9yZS5cbiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIHN5bmNSZWNvcmRzKFxuICBjbG91ZG5zVXNlcm5hbWU6IHN0cmluZyxcbiAgY2xvdWRuc1Bhc3N3b3JkOiBzdHJpbmcsXG4gIGRlc2lyZWQ6IERlc2lyZWRSZWNvcmRbXSxcbiAgdHRsVmFsdWU6IHN0cmluZyxcbiAgZHJ5UnVuOiBib29sZWFuLFxuICBwcnVuZSA9IGZhbHNlXG4pOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgd2FudGVkID0gbmV3IFNldChkZXNpcmVkLm1hcCgocmVjb3JkKSA9PiByZWNvcmRLZXkocmVjb3JkLnpvbmVOYW1lLCByZWNvcmQuaG9zdE5hbWUsIHJlY29yZC50eXBlKSkpXG4gIGNvbnN0IHJlZnVzZWQ6IHN0cmluZ1tdID0gW11cbiAgZm9yIChjb25zdCByZWNvcmQgb2YgZGVzaXJlZCkge1xuICAgIHRyeSB7XG4gICAgICBhd2FpdCBjcmVhdGVPclVwZGF0ZUNsb3VkbnNSZXNvdXJjZShjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgcmVjb3JkLCB0dGxWYWx1ZSwgd2FudGVkLCBkcnlSdW4pXG4gICAgfSBjYXRjaCAoZXJyKSB7XG4gICAgICBpZiAoIShlcnIgaW5zdGFuY2VvZiBSZWZ1c2VkRXJyb3IpKSB0aHJvdyBlcnJcbiAgICAgIGNvbnNvbGUuZXJyb3IoJ0VSUk9SJywgZXJyLm1lc3NhZ2UpXG4gICAgICByZWZ1c2VkLnB1c2goZXJyLm1lc3NhZ2UpXG4gICAgfVxuICB9XG4gIGlmIChyZWZ1c2VkLmxlbmd0aCkge1xuICAgIHRocm93IG5ldyBFcnJvcihgJHtyZWZ1c2VkLmxlbmd0aH0gZXhwb3J0JHtyZWZ1c2VkLmxlbmd0aCA9PT0gMSA/ICcnIDogJ3MnfSByZWZ1c2VkJHtwcnVuZSA/ICcsIHNvIG5vdGhpbmcgd2FzIHBydW5lZCcgOiAnJ306ICR7cmVmdXNlZC5qb2luKCc7ICcpfWApXG4gIH1cbn1cblxuLyoqIEZvcmdldHMgdGhlIGNhY2hlZCB6b25lIGxpc3RpbmdzLCBiZXR3ZWVuIHRlc3RzLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGNsZWFyWm9uZUNhY2hlKCk6IHZvaWQge1xuICB6b25lUmVjb3Jkc0NhY2hlLmNsZWFyKClcbn1cblxuYXN5bmMgZnVuY3Rpb24gYWRkUmVjb3JkKGNsb3VkbnNVc2VybmFtZTogc3RyaW5nLCBjbG91ZG5zUGFzc3dvcmQ6IHN0cmluZywgZGVzaXJlZDogRGVzaXJlZFJlY29yZCwgdHRsVmFsdWU6IHN0cmluZywgbm90ZTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHJlc3VsdCA9IGF3YWl0IGNsb3VkbnNSZXN0Q2FsbChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgJ1BPU1QnLCAnL2Rucy9hZGQtcmVjb3JkLmpzb24nLCB7XG4gICAgJ2RvbWFpbi1uYW1lJzogZGVzaXJlZC56b25lTmFtZSxcbiAgICBob3N0OiBkZXNpcmVkLmhvc3ROYW1lLFxuICAgICdyZWNvcmQtdHlwZSc6IGRlc2lyZWQudHlwZSxcbiAgICByZWNvcmQ6IGRlc2lyZWQudmFsdWUsXG4gICAgdHRsOiB0dGxWYWx1ZSxcbiAgICAuLi4oZGVzaXJlZC5wcmlvcml0eSAhPT0gdW5kZWZpbmVkID8geyBwcmlvcml0eTogZGVzaXJlZC5wcmlvcml0eSB9IDoge30pLFxuICB9KVxuICBhc3NlcnRTdWNjZXNzKHJlc3VsdCwgJ0FkZCByZWNvcmQnKVxuICB6b25lUmVjb3Jkc0NhY2hlLmRlbGV0ZShkZXNpcmVkLnpvbmVOYW1lKVxuICBjb25zdCBjcmVhdGVkSWQgPSByZXN1bHQ/LmRhdGE/LmlkXG4gIGlmIChjcmVhdGVkSWQpIGF3YWl0IHNldFJlY29yZE5vdGUoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsIGRlc2lyZWQuem9uZU5hbWUsIFN0cmluZyhjcmVhdGVkSWQpLCBub3RlLCBmYWxzZSlcbn1cblxuLyoqXG4gKiBTd2FwcyByZWNvcmRzIG9mIGFub3RoZXIgdHlwZSBmb3IgdGhlIGV4cG9ydCdzIHJlY29yZCwgc3VjaCBhcyBhbiBBTElBUyBmb3IgYSBDTkFNRS5cbiAqXG4gKiBDbG91RE5TIGNhbid0IGNoYW5nZSBhIHJlY29yZCdzIHR5cGUsIGFuZCB3b24ndCBhZGQgdGhlIG5ldyByZWNvcmQgd2hpbGUgdGhlIG9sZCBvbmUgY29sbGlkZXMsIHNvXG4gKiB0aGUgb2xkIG9uZXMgZ28gZmlyc3QgYW5kIHRoZSBuZXcgb25lIGlzIGFkZGVkIHN0cmFpZ2h0IGFmdGVyOiB0aGUgaG9zdCBpcyB3aXRob3V0IGEgcmVjb3JkIG9ubHlcbiAqIGJldHdlZW4gdGhvc2UgdHdvIGNhbGxzLiBJZiB0aGUgYWRkIGZhaWxzLCB0aGUgb2xkIHJlY29yZHMgYXJlIHB1dCBiYWNrIGFzIHRoZXkgd2VyZSwgbm90ZVxuICogaW5jbHVkZWQsIHNvIGEgZmFpbGVkIHN3aXRjaCBsZWF2ZXMgdGhlIGhvc3Qgc2VydmluZyB3aGF0IGl0IHNlcnZlZCBiZWZvcmUuXG4gKi9cbmFzeW5jIGZ1bmN0aW9uIHJlcGxhY2VSZWNvcmRzKFxuICBjbG91ZG5zVXNlcm5hbWU6IHN0cmluZyxcbiAgY2xvdWRuc1Bhc3N3b3JkOiBzdHJpbmcsXG4gIGRlc2lyZWQ6IERlc2lyZWRSZWNvcmQsXG4gIHR0bFZhbHVlOiBzdHJpbmcsXG4gIG5vdGU6IHN0cmluZyxcbiAgcmVwbGFjZWQ6IENsb3VkbnNSZWNvcmRbXVxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHsgem9uZU5hbWUgfSA9IGRlc2lyZWRcbiAgY29uc3QgZGVsZXRlZDogQ2xvdWRuc1JlY29yZFtdID0gW11cbiAgdHJ5IHtcbiAgICBmb3IgKGNvbnN0IHJlY29yZCBvZiByZXBsYWNlZCkge1xuICAgICAgY29uc3QgcmVzdWx0ID0gYXdhaXQgY2xvdWRuc1Jlc3RDYWxsKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCAnUE9TVCcsICcvZG5zL2RlbGV0ZS1yZWNvcmQuanNvbicsIHtcbiAgICAgICAgJ2RvbWFpbi1uYW1lJzogem9uZU5hbWUsXG4gICAgICAgICdyZWNvcmQtaWQnOiByZWNvcmQuaWQsXG4gICAgICB9KVxuICAgICAgYXNzZXJ0U3VjY2VzcyhyZXN1bHQsICdEZWxldGUgcmVjb3JkJylcbiAgICAgIGRlbGV0ZWQucHVzaChyZWNvcmQpXG4gICAgfVxuICAgIHpvbmVSZWNvcmRzQ2FjaGUuZGVsZXRlKHpvbmVOYW1lKVxuICAgIGF3YWl0IGFkZFJlY29yZChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgZGVzaXJlZCwgdHRsVmFsdWUsIG5vdGUpXG4gIH0gY2F0Y2ggKGVycikge1xuICAgIHpvbmVSZWNvcmRzQ2FjaGUuZGVsZXRlKHpvbmVOYW1lKVxuICAgIGNvbnN0IHJlc3RvcmVkOiBzdHJpbmdbXSA9IFtdXG4gICAgZm9yIChjb25zdCByZWNvcmQgb2YgZGVsZXRlZCkge1xuICAgICAgdHJ5IHtcbiAgICAgICAgY29uc3Qgb2xkOiBEZXNpcmVkUmVjb3JkID0ge1xuICAgICAgICAgIHpvbmVOYW1lLFxuICAgICAgICAgIGhvc3ROYW1lOiByZWNvcmQuaG9zdCxcbiAgICAgICAgICB0eXBlOiByZWNvcmQudHlwZSxcbiAgICAgICAgICB2YWx1ZTogcmVjb3JkLnJlY29yZCxcbiAgICAgICAgICAuLi4ocmVjb3JkLnByaW9yaXR5ICE9PSB1bmRlZmluZWQgJiYgcmVjb3JkLnByaW9yaXR5ICE9PSBudWxsICYmIHJlY29yZC5wcmlvcml0eSAhPT0gJycgPyB7IHByaW9yaXR5OiBTdHJpbmcocmVjb3JkLnByaW9yaXR5KSB9IDoge30pLFxuICAgICAgICAgIHN0YWNrTmFtZTogJycsXG4gICAgICAgICAgZXhwb3J0TmFtZTogJycsXG4gICAgICAgIH1cbiAgICAgICAgYXdhaXQgYWRkUmVjb3JkKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCBvbGQsIFN0cmluZyhyZWNvcmQudHRsKSwgcmVjb3JkLm5vdGUgfHwgJycpXG4gICAgICAgIHJlc3RvcmVkLnB1c2goYCR7cmVjb3JkLnR5cGV9ICR7cmVjb3JkLnJlY29yZH1gKVxuICAgICAgfSBjYXRjaCAocmVzdG9yZUVycikge1xuICAgICAgICBjb25zb2xlLmVycm9yKCdFUlJPUiBjb3VsZCBub3QgcmVzdG9yZScsIHJlY29yZC50eXBlLCByZWNvcmQucmVjb3JkLCAnYXQnLCByZWNvcmQuaG9zdCB8fCAnKGFwZXgpJywgem9uZU5hbWUsICctJywgKHJlc3RvcmVFcnIgYXMgRXJyb3IpLm1lc3NhZ2UpXG4gICAgICB9XG4gICAgfVxuICAgIGNvbnN0IGxvc3QgPSBkZWxldGVkLmxlbmd0aCAtIHJlc3RvcmVkLmxlbmd0aFxuICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgIGBSZXBsYWNlIGZhaWxlZDogJHsoZXJyIGFzIEVycm9yKS5tZXNzYWdlfS4gYCArXG4gICAgICAgIChsb3N0XG4gICAgICAgICAgPyBgJHtsb3N0fSBvZiB0aGUgb2xkIHJlY29yZHMgY291bGQgTk9UIGJlIHB1dCBiYWNrOyBmaXggJHtkZXNpcmVkLmhvc3ROYW1lIHx8ICcoYXBleCknfS4ke3pvbmVOYW1lfSBieSBoYW5kYFxuICAgICAgICAgIDogcmVzdG9yZWQubGVuZ3RoXG4gICAgICAgICAgICA/IGBQdXQgYmFjayAke3Jlc3RvcmVkLmpvaW4oJywgJyl9YFxuICAgICAgICAgICAgOiAnTm90aGluZyB3YXMgZGVsZXRlZCcpXG4gICAgKVxuICB9XG4gIGF3YWl0IHZlcmlmeVJlY29yZChjbG91ZG5zVXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgZGVzaXJlZCwgdHRsVmFsdWUpXG4gIGNvbnN0IGxlZnQgPSAoYXdhaXQgbGlzdFpvbmVSZWNvcmRzKGNsb3VkbnNVc2VybmFtZSwgY2xvdWRuc1Bhc3N3b3JkLCB6b25lTmFtZSwgdHJ1ZSkpLmZpbHRlcigocmVjb3JkKSA9PiByZXBsYWNlZC5zb21lKChvbGQpID0+IG9sZC5pZCA9PT0gcmVjb3JkLmlkKSlcbiAgaWYgKGxlZnQubGVuZ3RoKSB0aHJvdyBuZXcgRXJyb3IoYFZlcmlmaWNhdGlvbiBmYWlsZWQ6ICR7ZGVzY3JpYmUobGVmdCl9IHN0aWxsIGF0ICR7ZGVzaXJlZC5ob3N0TmFtZX0uJHt6b25lTmFtZX0gYWZ0ZXIgdGhlIHJlcGxhY2VgKVxufVxuXG4vKipcbiAqIFJlYWRzIHRoZSByZWNvcmQgYmFjayBhbmQgY29tcGxhaW5zIGlmIGl0IGlzIG5vdCB3aGF0IHdhcyBqdXN0IHdyaXR0ZW4uXG4gKlxuICogV2l0aG91dCB0aGlzIHRoZSBsb2cgcmVwb3J0cyBpbnRlbnQgcmF0aGVyIHRoYW4gb3V0Y29tZSwgd2hpY2ggaXMgaG93IGEgY3V0b3ZlciB0aGF0IG5ldmVyXG4gKiBoYXBwZW5lZCBjYW4gbG9vayBsaWtlIGEgY2xlYW4gcnVuLiBOb3RlIHRoaXMgY29uZmlybXMgdGhlIHN0b3JlZCByZWNvcmQgb25seSDigJQgQ2xvdUROUyByZXNvbHZlc1xuICogQUxJQVMgdGFyZ2V0cyBvbiBpdHMgb3duIHNjaGVkdWxlLCBzbyB3aGF0IHRoZSB6b25lICpzZXJ2ZXMqIGNhbiBsYWcgdGhlIHJlY29yZCBieSBhIGxvbmcgd2F5LlxuICovXG5hc3luYyBmdW5jdGlvbiB2ZXJpZnlSZWNvcmQoY2xvdWRuc1VzZXJuYW1lOiBzdHJpbmcsIGNsb3VkbnNQYXNzd29yZDogc3RyaW5nLCBkZXNpcmVkOiBEZXNpcmVkUmVjb3JkLCB0dGxWYWx1ZTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IHJlY29yZHMgPSBhd2FpdCBsaXN0Wm9uZVJlY29yZHMoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsIGRlc2lyZWQuem9uZU5hbWUsIHRydWUpXG4gIGNvbnN0IHN0b3JlZCA9IHJlY29yZHMuZmluZCgocmVjb3JkKSA9PiByZWNvcmQuaG9zdCA9PT0gZGVzaXJlZC5ob3N0TmFtZSAmJiByZWNvcmQudHlwZSA9PT0gZGVzaXJlZC50eXBlKVxuICBpZiAoIXN0b3JlZCkge1xuICAgIHRocm93IG5ldyBFcnJvcihgVmVyaWZpY2F0aW9uIGZhaWxlZDogJHtkZXNpcmVkLmhvc3ROYW1lfS4ke2Rlc2lyZWQuem9uZU5hbWV9ICR7ZGVzaXJlZC50eXBlfSBpcyBtaXNzaW5nIGFmdGVyIHdyaXRlYClcbiAgfVxuICBpZiAoc3RvcmVkLnJlY29yZCAhPT0gZGVzaXJlZC52YWx1ZSB8fCBTdHJpbmcoc3RvcmVkLnR0bCkgIT09IFN0cmluZyh0dGxWYWx1ZSkgfHwgIXNhbWVQcmlvcml0eShzdG9yZWQsIGRlc2lyZWQpKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgYFZlcmlmaWNhdGlvbiBmYWlsZWQ6ICR7ZGVzaXJlZC5ob3N0TmFtZX0uJHtkZXNpcmVkLnpvbmVOYW1lfSAke2Rlc2lyZWQudHlwZX0gaXMgJHtzdG9yZWQucmVjb3JkfSAodHRsICR7c3RvcmVkLnR0bH0sIHByaW9yaXR5ICR7c3RvcmVkLnByaW9yaXR5ID8/ICctJ30pLCBleHBlY3RlZCAke2Rlc2lyZWQudmFsdWV9ICh0dGwgJHt0dGxWYWx1ZX0sIHByaW9yaXR5ICR7ZGVzaXJlZC5wcmlvcml0eSA/PyAnLSd9KWBcbiAgICApXG4gIH1cbn1cblxuLyoqIFdoZXRoZXIgYSBzdG9yZWQgcmVjb3JkIGhhcyB0aGUgcHJlZmVyZW5jZSB0aGUgZXhwb3J0IGFza3MgZm9yOyBvbmx5IE1YIGV4cG9ydHMgYXNrIGZvciBvbmUuICovXG5mdW5jdGlvbiBzYW1lUHJpb3JpdHkoc3RvcmVkOiBDbG91ZG5zUmVjb3JkLCBkZXNpcmVkOiBEZXNpcmVkUmVjb3JkKTogYm9vbGVhbiB7XG4gIHJldHVybiBkZXNpcmVkLnByaW9yaXR5ID09PSB1bmRlZmluZWQgfHwgU3RyaW5nKHN0b3JlZC5wcmlvcml0eSkgPT09IGRlc2lyZWQucHJpb3JpdHlcbn1cblxuLyoqXG4gKiBEZWxldGVzIG1hbmFnZWQgcmVjb3JkcyB3aG9zZSBleHBvcnQgbm8gbG9uZ2VyIGV4aXN0cy5cbiAqXG4gKiBPbmx5IHJlY29yZHMgY2FycnlpbmcgdGhpcyB0b29sJ3Mgbm90ZSBhcmUgY29uc2lkZXJlZCwgYW5kIHdoZW4gLS1zdGFjayB3YXMgZ2l2ZW4gb25seSB0aG9zZVxuICogd2hvc2Ugbm90ZSBuYW1lcyBvbmUgb2YgdGhvc2Ugc3RhY2tzIOKAlCBvdGhlcndpc2Ugc3luY2luZyBvbmUgc3RhY2sgd291bGQgZGVsZXRlIHRoZSByZWNvcmRzIG9mXG4gKiBhbm90aGVyLlxuICovXG5hc3luYyBmdW5jdGlvbiBwcnVuZU9ycGhhbnMoXG4gIGNsb3VkbnNVc2VybmFtZTogc3RyaW5nLFxuICBjbG91ZG5zUGFzc3dvcmQ6IHN0cmluZyxcbiAgem9uZU5hbWVzOiBzdHJpbmdbXSxcbiAgZGVzaXJlZDogRGVzaXJlZFJlY29yZFtdLFxuICBzdGFja1Njb3BlOiBTZXQ8c3RyaW5nPiB8IHVuZGVmaW5lZCxcbiAgb3B0aW9uczogT3B0aW9uc1xuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnN0IGRlc2lyZWRLZXlzID0gbmV3IFNldChkZXNpcmVkLm1hcCgocmVjb3JkKSA9PiByZWNvcmRLZXkocmVjb3JkLnpvbmVOYW1lLCByZWNvcmQuaG9zdE5hbWUsIHJlY29yZC50eXBlKSkpXG4gIGNvbnN0IG9ycGhhbnM6IHsgem9uZU5hbWU6IHN0cmluZzsgcmVjb3JkOiBDbG91ZG5zUmVjb3JkIH1bXSA9IFtdXG5cbiAgZm9yIChjb25zdCB6b25lTmFtZSBvZiB6b25lTmFtZXMpIHtcbiAgICBmb3IgKGNvbnN0IHJlY29yZCBvZiBhd2FpdCBsaXN0Wm9uZVJlY29yZHMoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsIHpvbmVOYW1lLCB0cnVlKSkge1xuICAgICAgY29uc3Qgc3RhY2sgPSBub3RlU3RhY2tOYW1lKHJlY29yZClcbiAgICAgIGlmIChzdGFjayA9PT0gdW5kZWZpbmVkKSBjb250aW51ZSAvLyBub3Qgb3Vyc1xuICAgICAgaWYgKHN0YWNrU2NvcGUgJiYgIXN0YWNrU2NvcGUuaGFzKHN0YWNrKSkgY29udGludWUgLy8gYW5vdGhlciBzdGFjaydzXG4gICAgICBpZiAoZGVzaXJlZEtleXMuaGFzKHJlY29yZEtleSh6b25lTmFtZSwgcmVjb3JkLmhvc3QsIHJlY29yZC50eXBlKSkpIGNvbnRpbnVlIC8vIHN0aWxsIHdhbnRlZFxuICAgICAgb3JwaGFucy5wdXNoKHsgem9uZU5hbWUsIHJlY29yZCB9KVxuICAgIH1cbiAgfVxuXG4gIGlmICghb3JwaGFucy5sZW5ndGgpIHtcbiAgICBjb25zb2xlLmxvZygnUFJVTkUgbm9uZScpXG4gICAgcmV0dXJuXG4gIH1cblxuICBmb3IgKGNvbnN0IHsgem9uZU5hbWUsIHJlY29yZCB9IG9mIG9ycGhhbnMpIHtcbiAgICBjb25zdCBuYW1lID0gcmVjb3JkLmhvc3QgPyBgJHtyZWNvcmQuaG9zdH0uJHt6b25lTmFtZX1gIDogem9uZU5hbWVcbiAgICBjb25zb2xlLmxvZyhvcHRpb25zLmRyeVJ1biA/ICdXT1VMRCBQUlVORScgOiAnUFJVTkUnLCBuYW1lLCByZWNvcmQudHlwZSwgcmVjb3JkLnJlY29yZCwgJ1pPTkUnLCB6b25lTmFtZSlcbiAgfVxuXG4gIGNvbnN0IG92ZXJDYXAgPSBvcnBoYW5zLmxlbmd0aCA+IG9wdGlvbnMubWF4UHJ1bmVcbiAgaWYgKG9wdGlvbnMuZHJ5UnVuKSB7XG4gICAgaWYgKG92ZXJDYXApIGNvbnNvbGUud2FybignV0FSTicsIGBBIHJlYWwgcnVuIHdvdWxkIHJlZnVzZTogJHtvcnBoYW5zLmxlbmd0aH0gcmVjb3JkcyBleGNlZWRzIC0tbWF4LXBydW5lICR7b3B0aW9ucy5tYXhQcnVuZX1gKVxuICAgIHJldHVyblxuICB9XG4gIGlmIChvdmVyQ2FwKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKGBSZWZ1c2luZyB0byBkZWxldGUgJHtvcnBoYW5zLmxlbmd0aH0gcmVjb3JkcyBpbiBvbmUgcnVuIChsaW1pdCAke29wdGlvbnMubWF4UHJ1bmV9KTsgcmFpc2UgLS1tYXgtcHJ1bmUgaWYgdGhpcyBpcyBpbnRlbmRlZGApXG4gIH1cblxuICBmb3IgKGNvbnN0IHsgem9uZU5hbWUsIHJlY29yZCB9IG9mIG9ycGhhbnMpIHtcbiAgICBjb25zdCByZXN1bHQgPSBhd2FpdCBjbG91ZG5zUmVzdENhbGwoY2xvdWRuc1VzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsICdQT1NUJywgJy9kbnMvZGVsZXRlLXJlY29yZC5qc29uJywge1xuICAgICAgJ2RvbWFpbi1uYW1lJzogem9uZU5hbWUsXG4gICAgICAncmVjb3JkLWlkJzogcmVjb3JkLmlkLFxuICAgIH0pXG4gICAgYXNzZXJ0U3VjY2VzcyhyZXN1bHQsICdEZWxldGUgcmVjb3JkJylcbiAgfVxufVxuXG4vKipcbiAqIFR1cm5zIGFuIGV4cG9ydCBuYW1lIGludG8gdGhlIHJlY29yZCBpdCBkZXNjcmliZXM6IENsb3VETlM6PHR5cGU+Ojxob3N0IGxhYmVscy4uLj4uXG4gKlxuICogREtJTSBpcyB0aGUgb25lIGZvcm0gdGhhdCBpcyBub3QgYSByZWNvcmQgdHlwZS4gQW4gZXhwb3J0IG5hbWUgbWF5IG9ubHkgaG9sZCBsZXR0ZXJzLCBkaWdpdHMsXG4gKiBjb2xvbnMgYW5kIGh5cGhlbnMsIGFuZCBhIERLSU0gcmVjb3JkIGxpdmVzIHVuZGVyIGBfZG9tYWlua2V5YCwgd2hpY2ggbm8gZXhwb3J0IG5hbWUgY2FuIHNwZWxsLlxuICogU28gQ2xvdUROUzpES0lNOjxzZWxlY3Rvcj46ZXhhbXBsZTpvcmcgc3RhbmRzIGZvciB0aGUgQ05BTUUgPHNlbGVjdG9yPi5fZG9tYWlua2V5LmV4YW1wbGUub3JnIC1cbiAqIHRoZSBzaGFwZSBTRVMgRWFzeSBES0lNIGFza3MgZm9yLCB0aHJlZSBvZiB0aGVtIHBlciBkb21haW4uXG4gKlxuICogRE1BUkMgaXMgdGhlIHNhbWUga2luZCBvZiBmb3JtIGZvciBgX2RtYXJjYDogQ2xvdUROUzpETUFSQzpleGFtcGxlOm9yZyBzdGFuZHMgZm9yIHRoZSBUWFQgcmVjb3JkXG4gKiBfZG1hcmMuZXhhbXBsZS5vcmcsIHdob3NlIHRleHQgaXMgdGhlIGV4cG9ydCB2YWx1ZSwgc3VjaCBhcyBgdj1ETUFSQzE7IHA9bm9uZWAuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBwYXJzZUV4cG9ydE5hbWUoZXhwb3J0TmFtZTogc3RyaW5nKTogeyByZXNvdXJjZVR5cGU6IHN0cmluZzsgcmVzb3VyY2VOYW1lOiBzdHJpbmcgfSB7XG4gIGNvbnN0IG5hbWVQYXJ0cyA9IGV4cG9ydE5hbWUuc3BsaXQoJzonKVxuICBpZiAobmFtZVBhcnRzWzFdID09PSAnRE1BUkMnKSB7XG4gICAgY29uc3QgZG9tYWluUGFydHMgPSBuYW1lUGFydHMuc2xpY2UoMilcbiAgICBpZiAoZG9tYWluUGFydHMubGVuZ3RoIDwgMiB8fCBkb21haW5QYXJ0cy5zb21lKChwYXJ0KSA9PiAhcGFydCkpIHtcbiAgICAgIHRocm93IG5ldyBFcnJvcihgRXhwb3J0ICR7ZXhwb3J0TmFtZX0gbXVzdCBiZSBDbG91RE5TOkRNQVJDOjxkb21haW4gbGFiZWxzPmApXG4gICAgfVxuICAgIHJldHVybiB7IHJlc291cmNlVHlwZTogJ1RYVCcsIHJlc291cmNlTmFtZTogYF9kbWFyYy4ke2RvbWFpblBhcnRzLmpvaW4oJy4nKX1gIH1cbiAgfVxuICBpZiAobmFtZVBhcnRzWzFdID09PSAnREtJTScpIHtcbiAgICBjb25zdCBbc2VsZWN0b3IsIC4uLmRvbWFpblBhcnRzXSA9IG5hbWVQYXJ0cy5zbGljZSgyKVxuICAgIGlmICghc2VsZWN0b3IgfHwgZG9tYWluUGFydHMubGVuZ3RoIDwgMikge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKGBFeHBvcnQgJHtleHBvcnROYW1lfSBtdXN0IGJlIENsb3VETlM6REtJTTo8c2VsZWN0b3I+Ojxkb21haW4gbGFiZWxzPmApXG4gICAgfVxuICAgIHJldHVybiB7IHJlc291cmNlVHlwZTogJ0NOQU1FJywgcmVzb3VyY2VOYW1lOiBgJHtzZWxlY3Rvcn0uX2RvbWFpbmtleS4ke2RvbWFpblBhcnRzLmpvaW4oJy4nKX1gIH1cbiAgfVxuICByZXR1cm4geyByZXNvdXJjZVR5cGU6IG5hbWVQYXJ0c1sxXSwgcmVzb3VyY2VOYW1lOiBuYW1lUGFydHMuc2xpY2UoMikuam9pbignLicpIH1cbn1cblxuLyoqXG4gKiBTcGxpdHMgYW4gZXhwb3J0IHZhbHVlIGludG8gdGhlIHJlY29yZCBhbmQsIGZvciBNWCwgaXRzIHByZWZlcmVuY2U6IGFuIE1YIGV4cG9ydCdzIHZhbHVlIGlzXG4gKiBgPHByaW9yaXR5PiA8bWFpbCBzZXJ2ZXI+YCwgc3VjaCBhcyBgMSBtYWlsLmV4YW1wbGUub3JnYCwgYXMgdGhlIHJlY29yZCBpcyB3cml0dGVuIGluIGEgem9uZSBmaWxlLlxuICogRXZlcnkgb3RoZXIgdHlwZSdzIHZhbHVlIGlzIHRoZSByZWNvcmQgYXMtaXMuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiBwYXJzZUV4cG9ydFZhbHVlKGV4cG9ydE5hbWU6IHN0cmluZywgcmVzb3VyY2VUeXBlOiBzdHJpbmcsIHZhbHVlOiBzdHJpbmcpOiB7IHZhbHVlOiBzdHJpbmc7IHByaW9yaXR5Pzogc3RyaW5nIH0ge1xuICBpZiAocmVzb3VyY2VUeXBlICE9PSAnTVgnKSByZXR1cm4geyB2YWx1ZSB9XG4gIGNvbnN0IG1hdGNoID0gdmFsdWUudHJpbSgpLm1hdGNoKC9eKFxcZCspXFxzKyhcXFMrKSQvKVxuICBpZiAoIW1hdGNoKSB0aHJvdyBuZXcgRXJyb3IoYEV4cG9ydCAke2V4cG9ydE5hbWV9IG11c3QgaGF2ZSB0aGUgdmFsdWUgXCI8cHJpb3JpdHk+IDxtYWlsIHNlcnZlcj5cIiwgc3VjaCBhcyBcIjEgbWFpbC5leGFtcGxlLm9yZ1wiYClcbiAgcmV0dXJuIHsgdmFsdWU6IG1hdGNoWzJdLCBwcmlvcml0eTogU3RyaW5nKE51bWJlcihtYXRjaFsxXSkpIH1cbn1cblxuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIG1haW4oKSB7XG4gIC8vIFBhcnNlZCBiZWZvcmUgdGhlIGJhbm5lciBzbyAtLXZlcnNpb24gYW5kIC0taGVscCBwcmludCBvbmx5IHdoYXQgYSBjYWxsZXIgYXNrZWQgZm9yLlxuICBjb25zdCBvcHRpb25zID0gcGFyc2VBcmdzKHByb2Nlc3MuYXJndi5zbGljZSgyKSlcbiAgY29uc29sZS5sb2coJ0Nsb3VETlMgQ2xvdWRGb3JtYXRpb24gU3luYyBieSBLZW5uZXRoIEZhbGNrIDxrZW5udUBjbG91ZGVuLm5ldD4gKEMpIENsb3VkZW4gT3kgMjAyMC0yMDI2JylcblxuICBpZiAoIW9wdGlvbnMudXNlcm5hbWUgfHwgIW9wdGlvbnMucGFzc3dvcmRQYXJhbWV0ZXIpIHtcbiAgICBjb25zb2xlLmVycm9yKFVTQUdFKVxuICAgIHByb2Nlc3MuZXhpdCgxKVxuICB9XG4gIGlmIChvcHRpb25zLmZvcmNlUHJ1bmUgJiYgIW9wdGlvbnMuem9uZU5hbWVzLmxlbmd0aCkge1xuICAgIGNvbnNvbGUuZXJyb3IoJy0tZm9yY2UtcHJ1bmUgbmVlZHMgYXQgbGVhc3Qgb25lIC0tem9uZTogd2l0aCBubyBleHBvcnRzIHRoZXJlIGlzIG5vdGhpbmcgdG8gaW5mZXIgYSB6b25lIGZyb20nKVxuICAgIHByb2Nlc3MuZXhpdCgxKVxuICB9XG5cbiAgY29uc3Qgc3NtID0gbmV3IFNTTUNsaWVudCh7fSlcbiAgY29uc3Qgem9uZUNhY2hlID0ge31cblxuICBjb25zdCByZXNwb25zZSA9IGF3YWl0IHNzbS5zZW5kKFxuICAgIG5ldyBHZXRQYXJhbWV0ZXJDb21tYW5kKHtcbiAgICAgIE5hbWU6IG9wdGlvbnMucGFzc3dvcmRQYXJhbWV0ZXIsXG4gICAgICBXaXRoRGVjcnlwdGlvbjogdHJ1ZSxcbiAgICB9KVxuICApXG4gIGNvbnN0IGNsb3VkbnNQYXNzd29yZCA9IHJlc3BvbnNlLlBhcmFtZXRlcj8uVmFsdWUgfHwgJydcblxuICAvLyBDb2xsZWN0IGV2ZXJ5dGhpbmcgdGhlIGV4cG9ydHMgYXNrIGZvciBiZWZvcmUgd3JpdGluZyBhbnl0aGluZywgc28gcHJ1bmluZyBjYW4gY29tcGFyZSBhZ2FpbnN0XG4gIC8vIHRoZSBjb21wbGV0ZSBwaWN0dXJlIHJhdGhlciB0aGFuIGFnYWluc3Qgd2hhdGV2ZXIgaGFzIGJlZW4gcHJvY2Vzc2VkIHNvIGZhci5cbiAgY29uc3QgZGVzaXJlZDogRGVzaXJlZFJlY29yZFtdID0gW11cbiAgLyoqIEV2ZXJ5IHNwZWxsaW5nIG9mIGEgc3RhY2sgdGhhdCBtYXRjaGVkLCBzbyAtLXN0YWNrIGNhbiBiZSBnaXZlbiBhcyBhIG5hbWUgb3IgYSBmdWxsIEFSTi4gKi9cbiAgY29uc3QgbWF0Y2hlZFN0YWNrcyA9IG5ldyBTZXQ8c3RyaW5nPigpXG4gIC8qKiBTaG9ydCBuYW1lcyBvbmx5LCB3aGljaCBpcyB0aGUgZm9ybSBvd25lcnNoaXAgbm90ZXMgY2FycnksIHNvIHBydW5pbmcgY2FuIGJlIHNjb3BlZCBieSB0aGVtLiAqL1xuICBjb25zdCBtYXRjaGVkU3RhY2tOYW1lcyA9IG5ldyBTZXQ8c3RyaW5nPigpXG4gIGNvbnN0IGNsb3VkRm9ybWF0aW9uID0gbmV3IENsb3VkRm9ybWF0aW9uQ2xpZW50KHt9KVxuICBsZXQgbmV4dFRva2VuXG4gIGRvIHtcbiAgICBjb25zdCByZXNwb25zZTogTGlzdEV4cG9ydHNPdXRwdXQgPSBhd2FpdCBjbG91ZEZvcm1hdGlvbi5zZW5kKG5ldyBMaXN0RXhwb3J0c0NvbW1hbmQoeyBOZXh0VG9rZW46IG5leHRUb2tlbiB9KSlcbiAgICBmb3IgKGNvbnN0IGV4cG9ydE9iaiBvZiByZXNwb25zZS5FeHBvcnRzIHx8IFtdKSB7XG4gICAgICBjb25zdCBzdGFja01hdGNoID0gZXhwb3J0T2JqLkV4cG9ydGluZ1N0YWNrSWQ/Lm1hdGNoKC9eYXJuOlteOl0rOmNsb3VkZm9ybWF0aW9uOlteOl0rOlteOl0rOnN0YWNrXFwvKFteL10rKVxcLy8pXG4gICAgICBjb25zdCBzdGFja05hbWUgPSBzdGFja01hdGNoID8gc3RhY2tNYXRjaFsxXSA6IGV4cG9ydE9iai5FeHBvcnRpbmdTdGFja0lkIHx8ICcnXG4gICAgICBpZiAob3B0aW9ucy5zdGFja05hbWVzLmxlbmd0aCAmJiAhb3B0aW9ucy5zdGFja05hbWVzLmluY2x1ZGVzKGV4cG9ydE9iai5FeHBvcnRpbmdTdGFja0lkIHx8ICcnKSAmJiAhb3B0aW9ucy5zdGFja05hbWVzLmluY2x1ZGVzKHN0YWNrTmFtZSkpIHtcbiAgICAgICAgY29udGludWVcbiAgICAgIH1cbiAgICAgIGlmICghZXhwb3J0T2JqLk5hbWU/Lm1hdGNoKC9eQ2xvdUROUzovKSkgY29udGludWVcblxuICAgICAgY29uc3QgeyByZXNvdXJjZVR5cGUsIHJlc291cmNlTmFtZSB9ID0gcGFyc2VFeHBvcnROYW1lKGV4cG9ydE9iai5OYW1lKVxuICAgICAgY29uc3QgeyB2YWx1ZSwgcHJpb3JpdHkgfSA9IHBhcnNlRXhwb3J0VmFsdWUoZXhwb3J0T2JqLk5hbWUsIHJlc291cmNlVHlwZSwgZXhwb3J0T2JqLlZhbHVlISlcbiAgICAgIGNvbnN0IHsgem9uZU5hbWUsIGhvc3ROYW1lIH0gPSBhd2FpdCBhdXRvRGV0ZWN0Q2xvdWRuc0hvc3RBbmRab25lKG9wdGlvbnMudXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgcmVzb3VyY2VOYW1lLCB6b25lQ2FjaGUpXG4gICAgICBtYXRjaGVkU3RhY2tzLmFkZChzdGFja05hbWUpXG4gICAgICBtYXRjaGVkU3RhY2tOYW1lcy5hZGQoc3RhY2tOYW1lKVxuICAgICAgaWYgKGV4cG9ydE9iai5FeHBvcnRpbmdTdGFja0lkKSBtYXRjaGVkU3RhY2tzLmFkZChleHBvcnRPYmouRXhwb3J0aW5nU3RhY2tJZClcbiAgICAgIGRlc2lyZWQucHVzaCh7XG4gICAgICAgIHpvbmVOYW1lLFxuICAgICAgICBob3N0TmFtZSxcbiAgICAgICAgdHlwZTogcmVzb3VyY2VUeXBlLFxuICAgICAgICB2YWx1ZSxcbiAgICAgICAgLi4uKHByaW9yaXR5ICE9PSB1bmRlZmluZWQgPyB7IHByaW9yaXR5IH0gOiB7fSksXG4gICAgICAgIHN0YWNrTmFtZSxcbiAgICAgICAgZXhwb3J0TmFtZTogZXhwb3J0T2JqLk5hbWUsXG4gICAgICB9KVxuICAgIH1cbiAgICBuZXh0VG9rZW4gPSByZXNwb25zZS5OZXh0VG9rZW5cbiAgfSB3aGlsZSAobmV4dFRva2VuKVxuXG4gIC8qKlxuICAgKiBBIC0tc3RhY2sgdGhhdCBtYXRjaGVkIG5vdGhpbmcgaXMgbmVhcmx5IGFsd2F5cyBhIHR5cG8gb3IgYSBzdGFjayB0aGF0IGhhcyBub3QgZGVwbG95ZWQgeWV0LlxuICAgKiBJdCB1c2VkIHRvIHBhc3Mgc2lsZW50bHkgYXMgYSBuby1vcDsgd2l0aCAtLXBydW5lIHRoZSBzYW1lIGNvbmRpdGlvbiB3b3VsZCBsb29rIGxpa2UgXCJldmVyeVxuICAgKiByZWNvcmQgaXMgYW4gb3JwaGFuXCIsIHNvIGl0IGlzIGZhdGFsIHRoZXJlIGFuZCBhIHdhcm5pbmcgb3RoZXJ3aXNlLlxuICAgKlxuICAgKiAtLWZvcmNlLXBydW5lIGlzIHRoZSBleGNlcHRpb246IGEgdG9ybi1kb3duIHN0YWNrIHByb2R1Y2luZyBubyBleHBvcnRzIGlzIHByZWNpc2VseSB0aGUgY2FzZSBpdFxuICAgKiBleGlzdHMgZm9yLCBhbmQgdGhlIGNhbGxlciBoYXMgYWxyZWFkeSBoYWQgdG8gbmFtZSB0aGUgem9uZSBleHBsaWNpdGx5IHRvIGdldCB0aGlzIGZhci5cbiAgICovXG4gIGZvciAoY29uc3Qgc3RhY2tOYW1lIG9mIG9wdGlvbnMuc3RhY2tOYW1lcykge1xuICAgIGlmICghbWF0Y2hlZFN0YWNrcy5oYXMoc3RhY2tOYW1lKSkge1xuICAgICAgY29uc3QgbWVzc2FnZSA9IGBTdGFjayAke3N0YWNrTmFtZX0gcHJvZHVjZWQgbm8gQ2xvdUROUyBleHBvcnRzYFxuICAgICAgaWYgKG9wdGlvbnMucHJ1bmUgJiYgIW9wdGlvbnMuZm9yY2VQcnVuZSkgdGhyb3cgbmV3IEVycm9yKGAke21lc3NhZ2V9OyByZWZ1c2luZyB0byBwcnVuZSBvbiBhbiB1bnZlcmlmaWVkIHN0YWNrIG5hbWVgKVxuICAgICAgY29uc29sZS53YXJuKCdXQVJOJywgbWVzc2FnZSlcbiAgICB9XG4gIH1cblxuICBhd2FpdCBzeW5jUmVjb3JkcyhvcHRpb25zLnVzZXJuYW1lLCBjbG91ZG5zUGFzc3dvcmQsIGRlc2lyZWQsIG9wdGlvbnMudHRsLCBvcHRpb25zLmRyeVJ1biwgb3B0aW9ucy5wcnVuZSlcblxuICBpZiAoIW9wdGlvbnMucHJ1bmUpIHJldHVyblxuXG4gIGlmICghZGVzaXJlZC5sZW5ndGggJiYgIW9wdGlvbnMuZm9yY2VQcnVuZSkge1xuICAgIGNvbnNvbGUud2FybignV0FSTiBObyBleHBvcnRzIG1hdGNoZWQsIHNvIG5vdGhpbmcgaXMga25vd24gdG8gYmUgd2FudGVkOyBza2lwcGluZyBwcnVuZS4gVXNlIC0tZm9yY2UtcHJ1bmUgd2l0aCAtLXpvbmUgaWYgdGhpcyBpcyBhIHRlYXJkb3duLicpXG4gICAgcmV0dXJuXG4gIH1cblxuICBjb25zdCB6b25lTmFtZXMgPSBbLi4ubmV3IFNldChbLi4ub3B0aW9ucy56b25lTmFtZXMsIC4uLmRlc2lyZWQubWFwKChyZWNvcmQpID0+IHJlY29yZC56b25lTmFtZSldKV1cbiAgLyoqXG4gICAqIE5vdGVzIHJlY29yZCB0aGUgc2hvcnQgc3RhY2sgbmFtZSwgc28gc2NvcGluZyBvbiB0aGUgcmF3IC0tc3RhY2sgdmFsdWVzIHdvdWxkIHNpbGVudGx5IHBydW5lXG4gICAqIG5vdGhpbmcgd2hlbiBvbmUgd2FzIGdpdmVuIGFzIGFuIEFSTi4gQm90aCBzcGVsbGluZ3MgZ28gaW46IHRoZSByZXNvbHZlZCBuYW1lcyBjb3ZlciB0aGUgQVJOXG4gICAqIGNhc2UsIGFuZCB0aGUgcmF3IHZhbHVlcyBjb3ZlciAtLWZvcmNlLXBydW5lLCB3aGVyZSBhIHRvcm4tZG93biBzdGFjayByZXNvbHZlcyB0byBub3RoaW5nLlxuICAgKi9cbiAgY29uc3Qgc3RhY2tTY29wZSA9IG9wdGlvbnMuc3RhY2tOYW1lcy5sZW5ndGggPyBuZXcgU2V0KFsuLi5tYXRjaGVkU3RhY2tOYW1lcywgLi4ub3B0aW9ucy5zdGFja05hbWVzXSkgOiB1bmRlZmluZWRcbiAgYXdhaXQgcHJ1bmVPcnBoYW5zKG9wdGlvbnMudXNlcm5hbWUsIGNsb3VkbnNQYXNzd29yZCwgem9uZU5hbWVzLCBkZXNpcmVkLCBzdGFja1Njb3BlLCBvcHRpb25zKVxufVxuIl19