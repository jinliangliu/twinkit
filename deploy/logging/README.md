# Unified log sink

TwinKit services log one JSON object per line. systemd writes stdout to the
journal, so no application change is needed: collect the journal, preserve the
JSON fields, and ship them to one place.

The example uses [Vector] because it reads journald on the host and can write
both Loki and a local file from one config. `vector.toml` collects:

- `twinkit-registry.service`
- `twinkit-twin.service`

and keeps `service`, `host` and `unit` as low-cardinality labels. `requestId`,
`path`, `status`, `durationMs` and `event` stay fields, so they can be searched
without exploding the label index.

## Install the collector

Install Vector from the official packages for the host distribution, then copy
the example:

```bash
sudo install -d -m 0750 /var/lib/vector /var/log/twinkit
sudo install -m 0644 deploy/logging/vector.toml /etc/vector/vector.toml
sudo systemctl enable --now vector
sudo systemctl status vector
```

If Vector is not packaged for the host, run the official image with the host
journal mounted read-only. Keep the config and data paths identical:

```bash
docker run --rm \
  --name twinkit-vector \
  -v /run/log/journal:/run/log/journal:ro \
  -v /etc/machine-id:/etc/machine-id:ro \
  -v /var/lib/vector:/var/lib/vector \
  -v /var/log/twinkit:/var/log/twinkit \
  -v "$PWD/deploy/logging/vector.toml:/etc/vector/vector.toml:ro" \
  timberio/vector:0.43.1-debian
```

## Verify without Loki

The file sink is independent of Loki:

```bash
sudo tail -f /var/log/twinkit/combined.jsonl
curl -s -H 'x-request-id: trace-check-12345678' \
  http://127.0.0.1:8790/health | jq .
```

A registry read event should contain `service: "twinkit-registry"`,
`event: "request"`, `requestId`, `status` and `durationMs`. A twin rejection
contains `event: "request_rejected"`; a failed reload contains
`event: "reload_failed"`.

## Point Loki at the right place

`endpoint = "http://127.0.0.1:3100"` assumes Loki is local. For Grafana Cloud or
a remote Loki, replace it with the tenant URL and add the auth block supported
by the Vector Loki sink. Keep credentials in a root-readable environment file or
Vector secret, never in `vector.toml` committed to the repository.

## What to query

Useful first queries after the pipeline is live:

```logql
{service="twinkit-twin"} | json | event="reload_failed"
{service="twinkit-twin"} | json | event="request_rejected" | status >= 500
{service="twinkit-registry"} | json | event="request" | status >= 400
{service=~"twinkit-.*"} | json | durationMs > 1000
```

The `/health` counters are process-lifetime snapshots, not a replacement for
these logs. Scrape them separately if you need rates or alerting.

[Vector]: https://vector.dev/docs/
