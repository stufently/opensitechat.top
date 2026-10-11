#!/usr/bin/env bash
set -euo pipefail
name=opensitechat-test-db
if ! docker container inspect "$name" >/dev/null 2>&1; then
  docker run -d --name "$name" --label opensitechat.purpose=testing -p 127.0.0.1:55437:5432 -e POSTGRES_PASSWORD=opensitechat-test-password -e POSTGRES_DB=opensitechat_test pgvector/pgvector:pg17 >/dev/null
else
  docker start "$name" >/dev/null
fi
for attempt in $(seq 1 60); do
  if docker exec "$name" pg_isready -U postgres -d opensitechat_test >/dev/null 2>&1; then exit 0; fi
  sleep 1
done
exit 1
