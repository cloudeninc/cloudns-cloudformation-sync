# ClouDNS CloudFormation Sync

Copyright (C) Clouden Oy 2020-2026, author Kenneth Falck <kennu@clouden.net>.

Released under the MIT license.

This tool can be used to autogenerate ClouDNS records for CloudFormation resources like CloudFront distributions and API Gateway domains.

## Installation

    bun add cloudns-cloudformation-sync

The command runs on Node.js 20 or later, so installing it with npm works too.

## Defining CloudFormation Exports

CloudFormation export name must specify the resource type and record hostname as follows:

    ClouDNS:CNAME:myhost:example:org

CloudFormation export value must specify the record value as-is (for instance, a distribution domain name):

    xxxxxxxxxxxxxx.cloudfront.net

The above example will generate the following record in the ClouDNS zone example.org:

    myhost.example.org CNAME xxxxxxxxxxxxxx.cloudfront.net

Other resource types are also allowed (A, AAAA, ALIAS, etc).

The zone is the most specific one the ClouDNS account holds. With both `example.org` and a delegated
`dev.example.org`, an export for `myhost:dev:example:org` is written into `dev.example.org`, which is
the zone that actually answers for it.

### DKIM records

An export name may only contain letters, digits, colons and hyphens, so it cannot spell the
`_domainkey` label every DKIM record lives under. Use the `DKIM` form instead, with the selector
first and then the domain:

    ClouDNS:DKIM:abcdefghijklmnopqrstuvwxyz012345:example:org

with the export value as the CNAME target:

    abcdefghijklmnopqrstuvwxyz012345.dkim.amazonses.com

That generates the following record in the ClouDNS zone example.org:

    abcdefghijklmnopqrstuvwxyz012345._domainkey.example.org CNAME abcdefghijklmnopqrstuvwxyz012345.dkim.amazonses.com

This is the shape Amazon SES Easy DKIM asks for, with three such records per domain.

### DMARC records

A DMARC record lives under `_dmarc`, which no export name can spell either. Use the `DMARC` form,
with the domain after it:

    ClouDNS:DMARC:example:org

with the record's text as the export value:

    v=DMARC1; p=none

That generates the following record in the ClouDNS zone example.org:

    _dmarc.example.org TXT v=DMARC1; p=none

### MX records

An MX export's value is the preference and the mail server, separated by a space, as in a zone
file:

    ClouDNS:MX:example:org

with the export value:

    1 mail.example.org

That generates the following record in the ClouDNS zone example.org:

    example.org MX 1 mail.example.org

A record is matched by its host and type, so one export manages one MX record per host.

## Command line usage

Use the cloudns-cloudformation-sync command to synchronize ClouDNS records.

    AWS_PROFILE=xxx cloudns-cloudformation-sync -u <username> -p <password-parameter> [options]

Options:

    -u, --username <name>           ClouDNS API sub-auth-user
    -p, --password-parameter <ssm>  SSM parameter holding the encrypted ClouDNS API password
    -t, --ttl <seconds>             TTL for generated records (defaults to 300)
    -s, --stack <name|arn>          Limit to this CloudFormation stack; repeatable
    -z, --zone <name>               Also scan this zone when pruning; repeatable
        --prune                     Delete managed records whose export is gone
        --force-prune               Also prune when no exports were found; requires --zone
        --max-prune <n>             Most records one run may delete (defaults to 10)
    -n, --dry-run                   Report what would change without changing it
    -h, --help                      Show help
    -V, --version                   Show the version

    AWS_PROFILE=xxx - Specify your AWS profile in ~/.aws/credentials as an environment variable
    DEBUG=1 - Print full stack traces instead of just the error message

You can create your ClouDNS API credentials in the ClouDNS management console.

The positional form from 1.x still works, so existing scripts do not need changing:

    AWS_PROFILE=xxx cloudns-cloudformation-sync <username> <password-parameter> [ttl [stackname...]]

## Record ownership

Every record this tool writes carries a ClouDNS record note naming the tool, the stack whose export
produced it, and that export:

    managed-by=cloudns-cloudformation-sync stack=my-stack export=ClouDNS:CNAME:myhost:example:org

The note is what makes deletion safe. A zone usually holds records nobody here created, and without
a marker there is no way to tell an orphan left by a deleted export from something added by hand.
Records without the marker are never touched.

Notes are stamped on every sync, so records created by earlier versions are adopted the next time
they are seen — there is nothing separate to run. Adoption is safe because a record is only stamped
when an export currently claims it, and the tool is already overwriting that record's value.

## Changing a record's type

An export can change type, such as from `ClouDNS:ALIAS:api:example:org` to `ClouDNS:CNAME:api:example:org`.
Prefer a CNAME everywhere but a zone apex. ClouDNS resolves an ALIAS target itself and keeps serving
the addresses it found, so when the target moves to new IPs, as API Gateway domains do, an ALIAS goes
on serving the old ones, while a CNAME follows at once.

ClouDNS can't change a record's type (`mod-record` answers Success and keeps the old type), and
it won't add a CNAME beside another record at the same host. So the sync deletes the old record and
adds the new one straight after, and reports it as `REPLACE`:

    REPLACE api.example.org ALIAS d-abc.execute-api.eu-west-1.amazonaws.com -> CNAME 300 d-abc.execute-api.eu-west-1.amazonaws.com

The host has no record only between those two calls. If adding the new record fails, the old one is
put back, note included. `--dry-run` shows the `REPLACE` without writing. A record is replaced only
when its note names the same stack as the export and no export in the run still claims it. Otherwise
the export is refused:

- A colliding record without the note was added by hand. It is reported, never deleted: remove it
  by hand, then sync again.
- A colliding record another stack wrote may still be exported there, even if this run (limited by
  `--stack`) doesn't see it. Remove that export first, and its record with `--prune`, then sync again.
- A CNAME at a zone apex is refused, since the apex holds SOA and NS records. Export an ALIAS there.

A refused export doesn't stop the others, which still sync. The run then fails, without pruning, so
that the deploy shows it.

## Pruning

Pruning is opt-in, and scoped to the stacks named with `--stack` so that syncing one stack never
deletes another's records.

    --prune        delete managed records whose export is gone, but only if this run found exports
    --force-prune  also prune when no exports were found, for a genuine teardown

The distinction matters. An empty export set is far more often a mistyped `--stack` or a failed AWS
call than an instruction to empty the zone, so `--prune` alone refuses to act on one. `--force-prune`
is the deliberate version and requires an explicit `--zone`, because with no exports there is nothing
to infer a zone from. Both are capped by `--max-prune`, and `--dry-run` shows what would go.

A `--stack` that matched no exports is a warning normally and an error under `--prune`: at that
point "no exports" and "delete everything" look identical, and the tool should not guess. Under
`--force-prune` it is a warning again, because a torn-down stack producing nothing is exactly the
case that flag exists for.

`--stack` accepts a stack name or a full stack ARN, and pruning is scoped correctly either way —
notes record the short name, and an ARN is resolved to it before the scope is applied.

## Verification

Writes are read back and compared, so the log reports what the zone holds rather than what the tool
intended. Note that this confirms the stored record only: ClouDNS resolves ALIAS targets on its own
schedule, so what the zone *serves* can lag a changed ALIAS record considerably. After repointing an
ALIAS, check with `dig` against the zone's nameservers before assuming the change is live.

## Development

The project uses bun as its package manager and Node.js as its runtime.

    bun install        # install dependencies from bun.lock, and build
    bun run build      # compile src/ into lib/
    bun run test       # the tests in test/, against a fake ClouDNS
    bun run ncucheck   # list available dependency upgrades
    bun run ncu        # apply them and reinstall
    bun publish        # build and publish to the npm registry

The compiled `lib/` is committed, so rebuild it before committing a change to `src/`.
