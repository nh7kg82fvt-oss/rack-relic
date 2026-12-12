# Private photo backup: implementation checkpoint

Prepared December 11, 2026 (America/Los_Angeles). **Code and local tests only. No cloud service was purchased or deployed, no production setting was changed, and no live backup or restore has been verified.**

## For the owner

The intended result is a private automatic copy of Rack Relic's photos, stored separately from the website, with at least a week of protection against deletion. Amazon runs the job, so the owner's Mac can stay closed. A separate check notices missed backups. A real restore test must succeed before we call the setup working.

The preparation now includes the storage connection, photo-reading connection, sample job, durable records, monitoring code and proposed Amazon configuration. The prepared worker cannot read production. Its initial mode uses one generated sample photo. The optional acceptance mode reads only the registered isolated test project.

**Next access blocker:** the available cloud browser received HTTP 403 with “Site Unavailable” at the AWS console, before a sign-in screen. An existing AWS account or a newly approved account must be accessible through a supported connection before hosted setup can continue. No account identity has been verified. Do not treat this as a password failure or proof that the user's own account is blocked.

The earlier approximately $5/month figure is a small-launch planning target, not a quote or spending cap. The account's free allowances, request counts, monitoring, Secrets Manager, source transfer and retained volume must be priced before paid activation. Cleanup is initially off, so stored copies would accumulate if scheduled tests were enabled indefinitely.

## Baseline and newer work checked

- [PR27](https://github.com/nh7kg82fvt-oss/rack-relic/pull/27) was rechecked before saving: head `fc4848d5f312b8cd59e66ef5cbe1ed627dfbfa7a`, still an open draft. Its existing backup core and registry are reused without modification.
- Newer foundation work at `a72f5c128250346fb386f12a884f769c35ecb4c9` includes closed scheduled tests and restore follow-up. It still records expiring one-shot authority, missing durable hosted receipt export and incomplete full-system recovery acceptance. It does not prove a running production photo backup.
- [Recovery requirements](../../docs/backup-recovery.md) remain controlling. The photo job is one part of the recovery set; database, Auth, configuration, Edge Functions and photo references must agree at restoration.

## Files and responsibilities

| File | Purpose |
|---|---|
| `s3-archive.cjs` | Fixed-account private S3 adapter; COMPLIANCE retention, create-only writes, checksum/version readback and provider policy inspection |
| `supabase-source.cjs` | Native private Storage inventory and exact-version reads, with narrowly scoped signed reader credentials |
| `worker.js` | Daily durable claim, bounded capture, immutable signed terminal receipt and completion record |
| `monitor.js` | Independently reads last verified time and reports missing/stale status |
| `aws-runtime.cjs` | Official SDK v3 bindings, fixed Oregon endpoints, one attempt and bounded requests |
| `cloudformation.json` | Proposed isolated AWS resources, disabled schedules and passive alarms |
| `build-package.py` | Local, deterministic synthetic-acceptance ZIP; preserves repository paths |

No module is imported by the production application. No existing application route, payment code, PR27 file, PR40 file or production workflow is modified by this package.

## Proposed Amazon configuration

Use an independent AWS backup account in `us-west-2`. The worker and S3 archive share that region. The template creates a private versioned bucket, COMPLIANCE Object Lock for eight days, a narrow worker role, a separate monitor role, a durable DynamoDB job table, two Lambda functions, two disabled schedules and three passive CloudWatch alarms.

Object writes supply `If-None-Match: *`, SHA-256, AES256 and explicit eight-day-plus-five-minute retention. The policy blocks deletion, ordinary overwrites and shorter retention. Actual provider identity, unique role ID, public-access settings, policy hash, ownership, versioning, encryption and retention are checked before a job record or secret is touched. The worker cannot change the archive policy or delete retained objects. Bucket lifecycle cleanup defaults off; any later nine-day expiry must be reviewed against matching SQL/photo recovery sets.

**COMPLIANCE retention is a real commitment once objects are uploaded.** Retained objects cannot be removed early through ordinary administrator deletion. Review the exact AWS account, bucket, retention and estimated cost before creating/uploading anything.

The 60-second overall deadline covers capture, receipt and durable completion; each SDK request also has a ten-second timeout. Lambda's 120-second limit leaves time to mark a failure. The current limits are 500 photos, 256 MiB total and 2 MiB per image. Exceeding them fails visibly. A growing marketplace needs a reviewed batched implementation before those limits are raised.

### Durable state and uncertain results

- Each UTC day has one `RUN#<mode>#YYYY-MM-DD` conditional claim and one snapshot UUID.
- `STATUS#synthetic` and `STATUS#acceptance` remain separate. Sample success can never establish production readiness.
- Every successful sample snapshot has a private immutable `receipt.json` containing actual S3 version IDs, content hashes, the manifest hash and HMAC-key version ID, authenticated with the separately stored HMAC key.
- A lost PUT acknowledgement is reconciled by reading the original key. A running/unknown day is never silently replaced by a new snapshot. Existing completed records are described only as recorded completion until independently reverified.
- A failed ledger/status commit may need manual reconciliation from the retained receipt. Do not force a new UUID, delete the existing claim or edit a row to VERIFIED as a substitute for verification.
- CloudWatch alarms have no email, Slack, SMS or webhook destinations. A recipient and delivery method must be confirmed, connected and tested before relying on unattended failure notification. No external message has been sent.

## Credentials and private-source prerequisites

The template receives secret ARNs, never secret values. Secrets must be separate, in the reviewed account and region. HMAC secret JSON has exactly this shape:

```json
{"keyBase64":"<base64 encoding of exactly 32 random bytes>"}
```

Generate the key securely only in the approved account setup. Preserve its version and a documented independent recovery method for at least as long as every corresponding backup. Destroying an authentication key can make verification impossible even when all locked photos survive. Do not commit keys, source JWTs, passwords, root JWT signing keys or broad service-role credentials.

The optional **one-shot isolated acceptance** source secret has this shape:

```json
{
  "projectRef": "tzymapahsfiyhgilsmxl",
  "subject": "<dedicated-reader-subject-UUID>",
  "publishableKey": "<sb_publishable_...>",
  "jwtPublicKey": {
    "kid": "<reviewed-public-key-ID>",
    "kty": "EC",
    "crv": "P-256",
    "alg": "ES256",
    "use": "sig",
    "x": "<public-coordinate>",
    "y": "<public-coordinate>"
  },
  "accessToken": "<short-lived-JWT-for-one-shot-acceptance>"
}
```

The fixed source JWT role is `rr_photo_backup_reader`, with a pinned subject, issuer, audience and public signing key. Tokens expire within one hour. A static access token cannot support daily production operation. The adapter rejects broad `service_role`, generic `authenticated`, `anon`, expired credentials and arbitrary source endpoints.

**Unfinished source work:** create/review the dedicated reader role, prove SELECT-only permissions for every current object and private bucket metadata, independently compare full inventories, and implement a trusted automated scoped-token issuer. A filtered RLS inventory cannot prove its own completeness. None of these source changes was installed in production. Native versioning is a public-alpha API and requires a same-project provider test before acceptance. Versioning settings were not changed.

## Review and activation sequence

1. Resolve AWS account access. Confirm the separate account, region and small-launch cost before any paid creation.
2. Review the template with AWS validation/IAM checks, pin and package SDK dependencies, and inspect the package digest. Current local tests do not validate a real CloudFormation deployment or IAM response shape.
3. In the approved archive account, prepare the HMAC secret and artifact bucket; create the isolated stack with both schedules disabled. Verify actual worker RoleId and canonically hashed bucket policy before supplying the execution pins.
4. Run the generated sample once. Independently read the retained manifest/receipt and every photo, confirm their exact versions/retention/checksums, and test policy rejection of unapproved writes. Do not attempt destructive operations against production or existing private data.
5. Complete source-role and automated-issuer work in the registered test environment. Test full inventory, version races, token expiry, no production writes and failure reporting. Changing the worker to acceptance requires changing the monitor and alarm BackupMode together.
6. Run an authorized isolated restore with matching database/Auth/configuration/Edge Functions. Reconcile each database photo reference and test private access. The existing restore core remains restricted to the registered isolated destination; no live restore endpoint was added.
7. Prepare a separate reviewed production-read integration; the worker in this checkpoint rejects production. After successful hosted restore and notification delivery tests, enable the daily cloud job and independent monitor, then observe a real scheduled completion and a deliberate safe failure. Preserve their durable receipts.

Steps 3–7 are **not completed**. Sample unit tests do not make the marketplace ready to launch.

## Local verification and package check

Run from the repository root with Node.js 22 or later:

```sh
node --test tests/backup-recovery-photos.test.cjs tests/photo-backup-s3.test.cjs tests/photo-backup-source.test.cjs tests/photo-backup-worker.test.cjs tests/photo-backup-infrastructure.test.cjs
```

The local set contains **77 passing checks**: 17 existing recovery checks, 20 S3 transport checks, 14 source checks, 14 worker/monitor checks and 12 infrastructure checks. These use synthetic data/injected transports. Existing tests exercise isolated restore behavior; no real provider restore was run. The full repository's unrelated test suite was not rerun because existing application files are unchanged.

Build a review-only acceptance artifact without deploying it:

```sh
python3 ops/photo-backup/build-package.py --output /tmp/rack-relic-photo-backup-synthetic.zip --synthetic-runtime-sdk
```

Its manifest explicitly records reliance on Lambda's runtime-provided SDK. Pin/review actual SDK dependencies and prove hosted behavior before a production package. The template handlers use `ops/photo-backup/worker.handler` and `ops/photo-backup/monitor.handler`, matching the retained ZIP paths.

## Primary provider references

- [S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) and [policy enforcement](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html)
- [S3 Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html) and [version/delete-marker behavior](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock-managing.html)
- [Supabase native object versioning](https://supabase.com/docs/guides/storage/buckets/object-versioning) and [S3 compatibility](https://supabase.com/docs/guides/storage/s3/compatibility)
- [Supabase database backup scope](https://supabase.com/docs/guides/platform/backups)
- [AWS Node.js runtime SDK](https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html) and [deployment package paths](https://docs.aws.amazon.com/lambda/latest/dg/nodejs-package.html)
- [S3 pricing](https://aws.amazon.com/s3/pricing/), [Lambda pricing](https://aws.amazon.com/lambda/pricing/) and [Supabase egress](https://supabase.com/docs/guides/platform/manage-your-usage/egress)
