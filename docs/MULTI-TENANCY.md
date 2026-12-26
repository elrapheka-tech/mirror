# Serving more than one org

Mirror is a single-tenant server: one deployment belongs to one organisation, whose first
account becomes its admin. The control plane in `apps/control` keeps that true and puts a
multi-tenant layer above it — it registers orgs and builds **one Mirror instance per org** on a
host's Docker daemon, each with its own volumes, signing secret, API key, and block of media
ports.

Nothing inside Mirror itself is tenant-aware, and nothing in the client protocol changed.

## Why an instance per org, and not tenants inside one server

A room lives on one media worker, workers are pinned to CPUs, recordings are written to a local
path, and `data/settings.json` holds one org's AI provider keys. Threading an org id through all
of that would also mean one org's media load lands on the same workers as everyone else's: a busy
room degrades a stranger's call. Separate containers give isolation, per-org capacity, and a
blast radius of one customer, and they keep `apps/signaling` the server it already was.

The cost is density — a container per org, idle or not — and that one Mirror release is running in
as many copies as there are orgs. `POST /api/orgs/:id/rotate-key` recreates a container in place,
which is also how an instance is moved to a newer image.

## How a request reaches an org

```
                               ┌─────────────────────────────────────────┐
 app.example.com ─► Traefik ─► │ control plane (apps/control) :7890      │
                               │  sign-up, dashboard, operator API       │
                               └──────────────────┬──────────────────────┘
                                         │ docker CLI, over the mounted socket
                                         ▼
 *.meet.example.com ─► Traefik ─► ┌──────────────┐  ┌──────────────┐
      (HTTP + WS)                 │ mirror-org-  │  │ mirror-org-  │
                                  │ acme :7880   │  │ beta :7880   │
 203.0.113.10:41000-41001/udp ───►│  workers     │  │  workers     │
 203.0.113.10:41002-41003/udp ───────────────────►  │              │
      (media, past every proxy)   └──────────────┘  └──────────────┘
                                         ▲
 203.0.113.10:3478 ──► coturn ───────────┘  (one relay, shared)
```

HTTP and WebSocket traffic goes through Traefik, which finds an instance by the labels the
control plane puts on it. The control plane reaches you the same way, through a container of its
own carrying the same kind of labels — Traefik routes to labelled containers on its network and
to nothing else, so a control plane running as a bare host process on `:7890` would be
unreachable no matter how the DNS pointed. **Media does not go through Traefik.** It is UDP straight from the browser to the worker,
so each instance publishes its own run of ports on the host and every instance announces the same
host address with its own block.

## Setting it up under Coolify

Coolify already runs Traefik, so the control plane does not run a proxy of its own — it labels the
containers it creates and lets Coolify's Traefik pick them up.

1. **DNS: a wildcard A record.** Every org gets a hostname nobody created in advance, so one
   record has to answer for all of them. In your DNS provider's panel for `example.com`, add:

   | Type | Name     | Value          | Proxy / TTL    |
   | ---- | -------- | -------------- | -------------- |
   | A    | `*.meet` | `203.0.113.10` | DNS only, auto |
   | A    | `app`    | `203.0.113.10` | DNS only, auto |

   The **Name** is relative to the zone, so `*.meet` in the `example.com` zone is
   `*.meet.example.com` — covering `acme.meet.example.com`, `beta.meet.example.com` and every
   other slug. Some panels want the full name instead; if yours shows existing records as
   `www.example.com` rather than `www`, enter `*.meet.example.com`. The value is the VPS's public
   IPv4 address, the same one you put in `CONTROL_ANNOUNCED_IP`.

   **On Cloudflare, set both records to "DNS only" (grey cloud), not proxied (orange).** Proxying
   breaks this setup three ways: it hides the origin IP that media UDP must reach, Cloudflare
   does not proxy wildcards without a paid add-on, and it intercepts the HTTP-01 challenge
   Traefik uses to get each certificate.

   A wildcard does not cover the bare `meet.example.com`, nor a second level like
   `a.b.meet.example.com` — neither of which is needed here, since slugs are a single label.

   Check it resolves before going further. Any name under the wildcard should answer, including
   one you have never used:

   ```sh
   dig +short anything-at-all.meet.example.com   # expect 203.0.113.10
   dig +short app.example.com
   ```

   Traefik then issues a certificate per hostname on first request (HTTP-01), so no wildcard
   certificate is needed. If you already hold one for the base domain, set
   `CONTROL_TRAEFIK_CERT_RESOLVER=none` and Traefik uses it.

2. **Build the instance image** on the host, since the control plane starts containers from it
   rather than pulling:

   ```sh
   docker build -t mirror:latest .
   ```

3. **Find Traefik's network**, and set `CONTROL_PROXY_NETWORK` to it:

   ```sh
   docker network ls | grep -i coolify
   ```

4. **Open the media port range** on any firewall in front of the host — `41000-45000/udp` by
   default. Traefik has nothing to do with these.

5. **Run one coturn for every instance.** A host can only bind 3478 once, so instances share a
   relay rather than each running their own. Give it a secret and put the same one in
   `CONTROL_TURN_SECRET`; each instance signs its own short-lived credentials with it.

   If you already run Mirror single-tenant from `docker-compose.yaml`, its coturn is this
   relay — do not start a second one, it cannot bind 3478 either. That coturn takes its secret
   from the server's data volume, so read the same value into `CONTROL_TURN_SECRET`:

   ```sh
   docker exec "$(docker ps -qf name=mirror --filter publish=7880)" cat data/turn.secret
   ```

   Otherwise, start one:

   ```sh
   docker run -d --name mirror-turn --restart unless-stopped \
     -p 3478:3478/udp -p 3478:3478/tcp -p 49160-49200:49160-49200/udp \
     coturn/coturn:4.19.2 -n --log-file=stdout --fingerprint \
     --use-auth-secret --static-auth-secret="$CONTROL_TURN_SECRET" --realm=mirror \
     --listening-port=3478 --external-ip=203.0.113.10 \
     --min-port=49160 --max-port=49200 \
     --no-multicast-peers --no-tcp-relay \
     --denied-peer-ip=0.0.0.0-255.255.255.255 \
     --allowed-peer-ip=203.0.113.10
   ```

6. **Configure the control plane.** The `CONTROL_*` section at the end of `.env.example` is all
   of it, and it reads the same `.env` as the server does, ignoring everything else in it.

   ```sh
   cp .env.example .env    # if you have not already; fill in the CONTROL_* section
   ```

   Set `CONTROL_APP_HOST` as well as `CONTROL_PUBLIC_URL`. They are the same hostname twice —
   compose builds the Traefik router rule from it and cannot strip a scheme itself.

   **Set a mailer too.** A sign-up is finished by following a link sent to the address given, so
   without one the control plane writes that link to its log and you paste it to the person
   yourself. Point it at a [Postal](https://postalserver.io) mailer's HTTP API, which works from
   a host that blocks outgoing SMTP ports:

   ```sh
   CONTROL_SMTP_API_URL=https://mailer.example.com
   CONTROL_SMTP_API_KEY=...        # that mail server > Credentials > API, in Postal
   CONTROL_SMTP_FROM=Mirror <no-reply@example.com>
   ```

   Both the URL and the key are needed, or the control plane refuses to start rather than quietly
   logging links instead. `CONTROL_SMTP_HOST` and its companions still work for an SMTP server,
   and are used when no mailer is set.

   Every instance is handed the same mailer as `SMTP_API_URL`, `SMTP_API_KEY` and `SMTP_FROM`, so
   meeting invitations work in each org with nothing for its admin to fill in. The address stays
   the one above, because that is the domain the mailer may send for; only the name in front of
   it becomes the org's, so Acme's invitations come from `Acme Inc <no-reply@example.com>`. An
   admin can still replace it under Settings > Server > Email, and
   `CONTROL_SMTP_SHARE_WITH_INSTANCES=false` keeps the mailer for the control plane alone.

7. **Build and start the control plane**, as a labelled container on the same network as the
   instances it creates:

   ```sh
   docker build -f Dockerfile.control -t mirror-control:latest .
   docker compose -f docker-compose.control.yaml \
     -f docker-compose.control.traefik.yaml up -d
   ```

   The second file holds the Traefik labels. They are an override rather than part of the
   compose file because whoever writes them has to write all of them — under Coolify that is
   Coolify, and the override is left off; see below.

   It prints every misconfiguration it can detect at start — a missing image, an unreachable
   daemon, a proxy network that does not exist — and `GET /admin/preflight` repeats them:

   ```sh
   docker compose -f docker-compose.control.yaml logs -f control
   ```

   **Why a container rather than `pnpm control`.** Coolify's Traefik routes to labelled
   containers on its network, and to nothing else. A host process listening on
   `:7890` is invisible to it: the DNS resolves, Traefik answers, and every request gets
   `503 no available server` from its catch-all because no router claims the hostname. The
   control plane is deployed exactly the way it deploys its instances, for the same reason.

   `pnpm control` still runs it directly, which is the right thing for local work and for a host
   with no Traefik in front of it. Put something in front of `:7890` yourself if you go that way.

   The container keeps its state in a named volume rather than the repo's `data/`, so if you
   already provisioned orgs with `pnpm control`, copy the registry across before starting it —
   otherwise it comes up with an empty one and the containers it already made are orphaned:

   ```sh
   docker run --rm -v mirror-control_mirror-control-data:/v -v "$PWD/data:/src:ro" \
     alpine sh -c 'cp /src/orgs.json /src/control.key /src/usage.json /v/ 2>/dev/null; chmod 600 /v/*'
   ```

   **If you deploy it as a Coolify resource** rather than over SSH, Coolify picks the compose
   file by path and nothing in the repo can tell it which one to read: a resource left on the
   default `/docker-compose.yaml` rebuilds the single-tenant server and its coturn, with no
   `control` service and no router for your hostname, however correct this file is. Create a
   **second** resource, of type Docker Compose, and set:

   | Field                   | Value                                               |
   | ----------------------- | --------------------------------------------------- |
   | Docker Compose Location | `/docker-compose.control.yaml`                      |
   | Environment             | the `CONTROL_*` variables, minus `CONTROL_APP_HOST` |

   Then **Domains → Add domain**, with the receiving service set to `control` and the internal
   port to `7890`:

   ```
   https://app.example.com:7890
   ```

   A domain has to name the service that receives it; a hostname set anywhere else on the
   resource does not reach `control`. The port is the container's, and `:7890` is required
   because it is not 80 — the public request still arrives on 443. The compose file declares
   `SERVICE_FQDN_CONTROL_7890`, which is what puts the service in that dropdown and what makes
   Coolify generate proxy labels for it; elsewhere it is an unread environment variable.

   `build.dockerfile` inside the file is what then selects `Dockerfile.control`.

   **Let Coolify write the Traefik labels, and do not add the override.** Coolify interpolates
   `${VARIABLES}` in a compose file's `environment:` but not in its `labels:`, which it passes
   through as text. A label written in the file therefore reaches Traefik as the literal
   ``Host(`${CONTROL_APP_HOST:?...}`)`` — not a hostname it can match — so every request falls
   through to the catch-all as `503 no available server`, and a certresolver named
   `${CONTROL_TRAEFIK_CERT_RESOLVER:-letsencrypt}` issues nothing, leaving the default
   certificate. The container meanwhile sits there healthy, which is what makes it confusing.
   The domain field is what Coolify generates working labels from.

   The `:7890` in the domain is the container's port, not a published one: Traefik dials it on
   the proxy network, so nothing needs publishing on the host under either path.

   Put the `CONTROL_*` variables in Coolify's environment tab, not in `.env`: the build container
   carries the repository at a commit, not your working tree, and `.env` is not in the repository.

   Leave **Advanced → Docker compose → Compose deployment** on its normal setting. Its other
   option, _Raw (deploy file as-is)_, hands the whole job back: by Coolify's own documentation
   you then "must provide the proxy labels, networking, and other behavior that the normal
   deployment path generates" — and since it still does not interpolate `labels:`, the hostname
   would have to be committed literally. The override file is the better home for that.

   **On the Docker socket.** `docker-compose.control.yaml` mounts `/var/run/docker.sock`, because
   creating an instance means creating a container. That is root-equivalent on the host. It is
   not a new exposure — running `pnpm control` as a member of the `docker` group grants precisely
   the same access, and provisioning cannot work without it — but it is worth knowing that this
   one container is as privileged as the daemon, and worth keeping `CONTROL_ADMIN_API_KEY` set.

## When a hostname does not answer

Traefik's two refusals mean different things, and telling them apart finds the fault quickly:

| What you get              | What it means                                                                                                                                                                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `404 page not found`      | No router matched. Nothing claims that hostname on that entrypoint.                                                                                                              |
| `503 no available server` | A router matched but its service has no healthy backend — **or** the request fell through to a catch-all, which is what Coolify's Traefik answers for any name it does not know. |
| `CN=TRAEFIK DEFAULT CERT` | No router with a cert resolver claimed the hostname, so none was ever issued.                                                                                                    |

A 503 on its own does not prove a router exists. Ask for a hostname nobody configured:

```sh
curl -sk -o - -w '\n%{http_code}\n' https://nothing-is-here.meet.example.com/
```

If that answers `503 no available server` too, the 503 is the catch-all and **nothing in Traefik
is configured for your hostname either**. If it answers `404`, the 503 was real and the container
behind it is down or listening on another port.

Then, on the host:

```sh
docker compose -f docker-compose.control.yaml ps
docker compose -f docker-compose.control.yaml logs --tail=50 control
docker network ls | grep -i coolify            # the network in CONTROL_PROXY_NETWORK
docker inspect -f '{{json .Config.Labels}}' mirror-control-control-1 | tr ',' '\n' | grep traefik
```

The usual causes, in the order they come up: the container is not on
`CONTROL_PROXY_NETWORK`; `CONTROL_APP_HOST` is unset or does not match the DNS record; the
service port label is not `7890`; or Coolify's cert resolver is named something other than
`letsencrypt` (set `CONTROL_TRAEFIK_CERT_RESOLVER`, and check its name in Coolify's Traefik
configuration).

## What a sign-up does

1. `POST /api/signup` registers an owner and an org, both unbuilt, and emails a confirmation
   link (with no mailer configured, writes it to the log). Nothing is provisioned yet, so a typo
   costs nothing.
2. Following the link confirms the address, signs the owner in, and starts the build.
3. The build allocates a media port block, generates `JWT_SECRET`, `API_KEY` and
   `ADMIN_API_KEY`, creates two volumes, **seeds the admin account**, starts the container with
   its Traefik labels, and waits for the image's own healthcheck.
4. The owner gets `https://<slug>.<base domain>` and their API key on the dashboard.

Provisioning takes a couple of minutes, so step 3 runs in the background and the dashboard polls.
A failure leaves the reason on the org record and removes the half-built container and its
volumes, so pressing _Try again_ starts clean.

### The admin account is seeded, not claimed

A fresh Mirror server gives its admin account to whoever visits first. On a public subdomain that
is a race, so the control plane writes `accounts.json` into the data volume **before the container
first starts**, with the owner already in it as admin. Mirror's hash format
(`scrypt$salt$key`) is copied across from the owner's control-plane account, so the owner signs
in to their instance with the same password and the password itself is never stored anywhere.

## For SDK users

Nothing in [the client protocol](PROTOCOL.md) changed, and no SDK release is needed. An org's
instance is an ordinary Mirror server; the SDK already takes the origin and key as arguments:

```ts
import { mintToken } from '@elesh/mirror-client/server';

const token = await mintToken({
  url: 'https://acme.meet.example.com', // the org's own instance
  apiKey: process.env.MIRROR_API_KEY, // the org's own key, from the dashboard
  room: 'daily-standup',
  identity: 'user_123',
});
```

Keys are per org, so one org's key is useless against another's instance, and rotating a key
touches nobody else. An org that wants its SDK clients to reach the instance from a different
origin needs `CORS_ORIGINS` on the instance — see the limits below.

## The dashboard

The control plane's pages are the room app's pages: they load `/style.css`, `/theme.js`,
`/icons.svg` and the same Inter font, which the control plane serves out of `apps/web/public`
when it has no file of its own at that path. So there is one set of design tokens, one light,
dark and system theme switch, and one set of buttons, fields and cards for both — not a copy
here that drifts from what everyone else sees.

`apps/control/public/control.css` holds **only what this app adds**, and everything it defines is
prefixed `cp-`. That stylesheet is 5,000 lines shorter than the one it sits on, and generic names
collide: an earlier cut of this page styled `.meter`, which is already the lobby's microphone
level meter, and the usage bars silently rendered as nothing. Classes the design system owns
(`btn`, `input`, `field`, `settings-card`, `page`, `hint`, `icon`) are used as they are, never
redefined.

## Metering

The control plane does not wait to be told what an instance is doing: it asks. Every
`CONTROL_METER_INTERVAL_SEC` it polls each active instance's `/stats` with that org's own API
key, and counts the answer as that much time.

| Measure             | How it is counted                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------- |
| Participant minutes | Participants at each poll × the time that poll covered. Ten people for six minutes is 60. |
| Room minutes        | Rooms at each poll × the time it covered                                                  |
| Recording minutes   | Rooms recording at each poll × the time it covered                                        |
| Peak participants   | The highest any poll saw, per day                                                         |
| Recording storage   | The recordings volume measured with `du`, every `CONTROL_STORAGE_INTERVAL_SEC`            |

Day totals per org live in `data/usage.json`, kept for just over a year. Months are UTC, wherever
the org is.

Two things follow from sampling rather than logging events, and are worth knowing before you
bill anyone on these numbers:

- **A call shorter than the interval can be missed entirely**, and every figure is accurate only
  to about one interval per call. At the default 60s that is fine for plan limits; it is not an
  invoice-grade record.
- **A poll that fails is not usage of zero** — it is no sample at all. An instance that is
  restarting, or whose certificate has not been issued yet, contributes nothing rather than
  dragging an average down. A gap shows up as a low `samples` count for that day.

Storage is a **level, not a sum**: the latest measurement replaces the last, so deleting
recordings brings an org back under its limit straight away rather than at the end of the month.

## Limits and automatic suspension

`CONTROL_PLAN_PARTICIPANT_MINUTES` and `CONTROL_PLAN_STORAGE_GB` are what an org gets each month;
0 means no limit. After each metering tick:

- At `CONTROL_QUOTA_WARN_PERCENT` of either limit, the owner is emailed — once per month.
- Past either limit, the instance is **stopped** and the owner told why. Its volumes stay, so
  nothing is lost; the dashboard shows the usage that stopped it.

An owner can resume once they are back under — which, for storage, means deleting recordings they
no longer need. Resuming while still over is refused rather than accepted and then undone by the
next tick.

Set `CONTROL_QUOTA_ENFORCE=false` to measure and display usage without ever stopping anything.
**Start there.** Watch a month of real numbers before you pick a plan and turn enforcement on.

One org can be given its own limits, which is how an operator un-sticks an org the meter
suspended — resuming alone lasts only until the next tick, because the usage that tripped the
limit is still there:

```sh
curl -X PUT https://app.example.com/admin/orgs/$ID/limits \
  -H "authorization: Bearer $CONTROL_ADMIN_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"limits":{"participantMinutes":50000,"storageGb":100}}'

# Back on the configured plan:
curl -X PUT .../limits -d '{"limits":null}'
```

There is still **no billing**: no prices, no payment provider, no invoices. What is here is the
meter and the enforcement that a billing system would sit on top of.

## Allowed origins

An org whose SDK clients are served from its own site, rather than from the instance, needs that
origin allowed. Owners set this themselves under _Allowed browser origins_ on the dashboard, or:

```sh
curl -X PATCH https://app.example.com/api/orgs/$ID \
  -H 'content-type: application/json' \
  -d '{"corsOrigins":["https://app.acme.com"]}'
```

Mirror reads `CORS_ORIGINS` from its environment at start, so **saving a change recreates the
container** and drops anyone in a call. Saving origins that are already set changes nothing and
restarts nothing, and the response says which happened (`restarted`). Only `/config` and
`/rooms/:id` are affected; `POST /tokens` is a backend call with the API key and never needs CORS.

## Owner accounts

An owner changes their own password on the dashboard. That signs out their other control-plane
sessions and nothing else.

**It does not change their password on their instance.** Provisioning copied the hash into the
instance's `accounts.json` once; from then on the two are separate, because the control plane
cannot safely rewrite a file a running server owns and shares with every account its admin has
since invited. The instance has its own reset, under _Settings > People_, from any admin there.

There is still no password reset on the control plane itself — an owner who forgets theirs needs
an operator.

## Operating it

|                                |                                                                   |
| ------------------------------ | ----------------------------------------------------------------- |
| `GET /admin/preflight`         | Everything that would make a provision fail                       |
| `GET /admin/orgs`              | Every org, its owner, container, and port block                   |
| `POST /admin/orgs/:id/suspend` | Stop an instance, keep its volumes                                |
| `POST /admin/orgs/:id/resume`  | Start it again                                                    |
| `DELETE /admin/orgs/:id`       | Remove the container, volumes, and record — recordings go with it |

Operator calls need `Authorization: Bearer $CONTROL_ADMIN_API_KEY`; with no key set they answer
only from localhost. Every instance carries `tech.mirror.org.slug`, so
`docker ps --filter label=tech.mirror.org.slug=acme` finds one and
`docker logs mirror-org-acme` says why it will not start.

`data/orgs.json` is the registry: owners, orgs, and the keys each instance was started with. It
is written `0600` and **it is the one file worth backing up** — without it the control plane no
longer knows which container belongs to whom. `data/usage.json` is worth backing up too, though
losing it only resets the month's counters rather than orphaning anything. The keys in it are stored as given, not hashed,
because an owner has to be able to read their API key back; this is the same posture as the AI
provider keys already in an instance's `data/settings.json`.

## Limits worth knowing

- **One host per control plane.** `DOCKER_HOST` can point at a remote daemon, but there is no
  scheduler choosing between several. Capacity is `(CONTROL_MEDIA_PORT_MAX -
CONTROL_MEDIA_PORT_MIN) / CONTROL_WORKERS_PER_ORG` instances, and the host's CPU and bandwidth
  long before that.
- **Instances share a TURN relay**, so they share its quotas. A per-org relay would need a port
  per org, or a second address.
- **No billing.** Usage is metered and limits are enforced, but there are no prices, no payment
  provider and no invoices, and metering is sampled rather than event-logged — good enough for
  plan limits, not for an invoice.
- **Changing allowed origins restarts an instance**, dropping anyone in a call, because Mirror
  reads `CORS_ORIGINS` at start.
- **Deleting an org deletes its recordings.** There is no export first.
- **Instances are not upgraded automatically.** A new image reaches an org only when its
  container is recreated.
- **Owners are not recoverable.** An owner can change their password, but there is no reset for
  one they have forgotten; that needs an operator. Their instance has its own reset, under
  Settings > People.
- **An owner's two passwords drift apart.** The instance was seeded with a copy of the hash and
  keeps its own from then on.
