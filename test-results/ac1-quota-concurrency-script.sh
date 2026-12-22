#!/bin/bash
RAW_KEY=$(node -e "console.log(JSON.parse(require('fs').readFileSync('/tmp/docker-test-key3.json')).rawKey)")
OUTDIR="/tmp/concurrency-v3"
rm -rf "$OUTDIR"
mkdir -p "$OUTDIR"

for i in $(seq 1 70); do
  (
    status=$(curl -s -o /dev/null -w "%{http_code}" -X POST http://localhost:8080/v1/chat/completions \
      -H "Content-Type: application/json" \
      -H "Authorization: Bearer $RAW_KEY" \
      -d "{\"model\":\"chat-fast\",\"messages\":[{\"role\":\"user\",\"content\":\"concurrency-v3-unique-$i-$(date +%s%N)\"}],\"stream\":false}")
    echo "$i $status" > "$OUTDIR/$i.result"
  ) &
done
wait
echo "=== Results ==="
cat "$OUTDIR"/*.result | awk '{print $2}' | sort | uniq -c
echo "=== Total files ==="
ls "$OUTDIR" | wc -l
