#!/usr/bin/env python3
"""Build a deterministic, production-disabled hosted-acceptance candidate.

This command only reads repository sources and writes a local ZIP. It never
uploads, creates cloud resources, reads credentials or enables a schedule.
"""
import argparse
import hashlib
import json
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parents[2]
SOURCES = [
    'server/backup_recovery_photos.cjs',
    'server/test_environment_registry.cjs',
    'ops/photo-backup/aws-runtime.cjs',
    'ops/photo-backup/s3-archive.cjs',
    'ops/photo-backup/supabase-source.cjs',
    'ops/photo-backup/worker.js',
    'ops/photo-backup/monitor.js',
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--synthetic-runtime-sdk', action='store_true',
                        help='Acknowledge unpinned Lambda runtime SDK for isolated synthetic acceptance only')
    args = parser.parse_args()
    if not args.synthetic_runtime_sdk:
        parser.error('Pinned AWS SDK dependencies are not yet installed. Only an explicitly acknowledged synthetic acceptance package can be built.')
    files = {name: (ROOT / name).read_bytes() for name in SOURCES}
    manifest = {
        'version': 1,
        'purpose': 'ISOLATED_SYNTHETIC_ACCEPTANCE_ONLY',
        'productionEnabled': False,
        'sdkSource': 'AWS Lambda Node.js 22 runtime SDK v3; exact hosted version and behavior still require verification',
        'files': {name: hashlib.sha256(data).hexdigest() for name, data in sorted(files.items())},
    }
    files['BUILD-MANIFEST.json'] = (json.dumps(manifest, sort_keys=True, indent=2) + '\n').encode()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(args.output, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in sorted(files.items()):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    print(json.dumps({'artifact': str(args.output), 'sha256': hashlib.sha256(args.output.read_bytes()).hexdigest(),
                      'purpose': manifest['purpose'], 'files': len(files)}))


if __name__ == '__main__':
    main()
