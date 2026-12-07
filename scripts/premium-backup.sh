#!/bin/sh
# Makes a private backup archive of every premium file (run BEFORE removing the public copies) and prints its SHA-256.
# Store the archive somewhere private and durable that is NOT this public repository (an encrypted drive, a private bucket in another account).
#   sh scripts/premium-backup.sh /path/to/premium-backup.tar.gz
set -eu
OUT="${1:?usage: premium-backup.sh /path/to/premium-backup.tar.gz}"
cd "$(dirname "$0")/.."
node -e "import('./scripts/premium-inventory.mjs').then(m=>{for(const r of m.build({history:false}).rows) if(r.class==='premium'&&!r.referenced_from_types.startsWith('removed')) console.log(r.path)})" > /tmp/ccu-premium-list.txt
tar -czf "$OUT" -T /tmp/ccu-premium-list.txt
echo "files: $(wc -l < /tmp/ccu-premium-list.txt)  archive: $OUT"
sha256sum "$OUT" | cut -d' ' -f1
