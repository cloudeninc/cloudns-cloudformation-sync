interface Options {
    username: string;
    passwordParameter: string;
    ttl: string;
    stackNames: string[];
    zoneNames: string[];
    prune: boolean;
    forcePrune: boolean;
    maxPrune: number;
    dryRun: boolean;
}
export interface DesiredRecord {
    zoneName: string;
    hostName: string;
    type: string;
    value: string;
    /** MX only: the preference, from the export value's first word */
    priority?: string;
    stackName: string;
    exportName: string;
}
export interface CloudnsRecord {
    id: string;
    host: string;
    type: string;
    ttl: string;
    record: string;
    priority?: string | number;
    note?: string;
}
export declare function parseArgs(argv: string[]): Options;
/**
 * The ClouDNS zone a record name belongs to, and its host name within that zone.
 *
 * The most specific zone the account holds wins, the way DNS delegation does: with both example.org
 * and a delegated dev.example.org, www.dev.example.org goes into dev.example.org, because a record
 * written into example.org under that name is never served once the subdomain is delegated. Checked
 * from the full name down to two labels, so a name that is itself a zone gets the apex (empty host).
 */
export declare function autoDetectCloudnsHostAndZone(cloudnsUsername: string, cloudnsPassword: string, name: string, zoneCache: any): Promise<{
    hostName: string;
    zoneName: string;
}>;
/** An export this run won't write, for a reason a person has to resolve. Other exports still sync. */
export declare class RefusedError extends Error {
}
/** What one export needs done to its record. */
export type RecordAction = {
    kind: 'ok' | 'adopt' | 'update';
    existing: CloudnsRecord;
} | {
    kind: 'create';
} | {
    kind: 'replace';
    replaced: CloudnsRecord[];
} | {
    kind: 'refuse';
    reason: string;
};
/** The key an export claims a record under, in prune's and replace's sense. */
export declare function recordKey(zoneName: string, hostName: string, type: string): string;
/**
 * Decides what an export needs, from the zone's records as they are now. Pure, so it can be tested
 * without ClouDNS.
 *
 * `wanted` holds the record keys every export in this run claims. A record of another type at the
 * same host is replaced only when this tool wrote it (its note) for the same stack, and no export in
 * the run still claims it: that is an export that changed type, such as ALIAS to CNAME. A record added by hand, or one another
 * export still wants, is never touched; the export is refused instead, so a person can sort it out.
 */
export declare function planRecord(records: CloudnsRecord[], desired: DesiredRecord, ttlValue: string, wanted: Set<string>): RecordAction;
/**
 * Writes every export's record. A refused export (a CNAME at an apex, or one blocked by a record
 * added by hand) doesn't stop the others, which still sync; the run fails at the end, before
 * pruning, so the deploy shows it. Any other error stops the run at once, as before.
 */
export declare function syncRecords(cloudnsUsername: string, cloudnsPassword: string, desired: DesiredRecord[], ttlValue: string, dryRun: boolean, prune?: boolean): Promise<void>;
/** Forgets the cached zone listings, between tests. */
export declare function clearZoneCache(): void;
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
export declare function parseExportName(exportName: string): {
    resourceType: string;
    resourceName: string;
};
/**
 * Splits an export value into the record and, for MX, its preference: an MX export's value is
 * `<priority> <mail server>`, such as `1 mail.example.org`, as the record is written in a zone file.
 * Every other type's value is the record as-is.
 */
export declare function parseExportValue(exportName: string, resourceType: string, value: string): {
    value: string;
    priority?: string;
};
export declare function main(): Promise<void>;
export {};
