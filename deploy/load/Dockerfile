# This local-only image tag is verified against its immutable image ID by test-load.sh.
FROM opensitechat-load-runtime:20261011-f9b2816271ef AS runtime
FROM pgvector/pgvector@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d
ENV TMPDIR=/var/tmp NODE_ENV=production
WORKDIR /app
COPY --from=runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=runtime /app/node_modules /app/node_modules
COPY --from=runtime /app/dist /app/dist
COPY apps/api /app/apps/api
COPY packages /app/packages
COPY tests/load /app/tests/load
COPY deploy/load/boot.sh /app/deploy/load/boot.sh
COPY deploy/load/postgresql.conf /app/deploy/load/postgresql.conf
COPY deploy/load/source-manifest.json /app/deploy/load/source-manifest.json
RUN export TMPDIR=/var/tmp; umask 077; printf '{"type":"module"}\n' > /app/package.json && chmod 700 /app/deploy/load/boot.sh && chown postgres:postgres /app/deploy/load/postgresql.conf && chmod 600 /app/deploy/load/postgresql.conf
ENTRYPOINT ["/app/deploy/load/boot.sh"]
