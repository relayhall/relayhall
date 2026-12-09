# Getting started with RelayHall

This guide installs the complete RelayHall core on one Linux host. It assumes a
fresh clone and no deployment-specific overlay.

## Prerequisites

- Git
- Docker Engine 24 or newer
- Docker Compose v2.24 or newer (`docker compose`, not legacy
  `docker-compose`)
- OpenSSL
- 2 GB RAM, one CPU core, and roughly 4 GB free disk for a small installation
- outbound access to fetch container images and npm packages during the first
  build

Verify them:

```bash
git --version
docker --version
docker compose version
openssl version
```

Run Docker as a user authorised for the local Docker daemon. Docker access is
host-root-equivalent; do not grant it casually.

## 1. Clone

```bash
git clone https://github.com/relayhall/relayhall.git
cd relayhall
```

On Windows, clone and run inside WSL2 (or use Git with LF line endings). The
repository pins LF in `.gitattributes`, so a clone made with
`core.autocrlf=true` still gets shell scripts and entrypoints that Linux can run;
an older clone that has them as CRLF is fixed by cloning again.

## 2. Configure

### Interactive setup (recommended)

```bash
./setup.sh
```

The script:

1. verifies Docker, Compose, and OpenSSL;
2. copies `.env.example` to the gitignored `.env`;
3. creates `relayhall.config.json` from its example, readable by the backend
   (mode `644`; it holds no secrets);
4. generates a database password and JWT signing secret;
5. hashes the dashboard password without writing its plaintext to disk;
6. asks for the public address (host name, scheme and port; by default
   `localhost`, `http` and the frontend port) and writes `CORS_ORIGIN` from it,
   and for `https` also `RELAYHALL_PUBLIC_API_URL` (single sign-on needs it);
7. generates the backend's four key sets into the gitignored
   `relayhall.keys.env` (mode `600`), only for a set Compose would not already
   pass to the backend, and never changing one that exists;
8. creates local data and backup directories.

Back up `relayhall.keys.env` with the database, stored apart from the dumps
([Key sets](../DEPLOYMENT.md#key-sets)).

Review the generated files before starting:

```bash
docker compose config --quiet
```

Never commit `.env`, `relayhall.keys.env`, `relayhall.config.json`, database
dumps, or `data/`.

### Manual setup

```bash
install -m 600 .env.example .env
install -m 644 relayhall.config.example.json relayhall.config.json
```

Edit `.env` and replace all three placeholders:

- `POSTGRES_PASSWORD` — a random database password;
- `JWT_SECRET` — at least 64 random bytes, for example
  `openssl rand -hex 64`;
- `DASHBOARD_PASSWORD_HASH` — a bcrypt hash. Dollar signs in a Compose env file
  must be doubled (`$` becomes `$$`). Running `./setup.sh` is the supported way
  to generate it safely.

The backend refuses to start while `POSTGRES_PASSWORD` or `JWT_SECRET` is still
the placeholder, and says which. Set `CORS_ORIGIN` to the exact origin your
browser uses.

The internal backend port is fixed at `3001`. `BACKEND_PORT`, `FRONTEND_PORT`,
and `POSTGRES_HOST_PORT` configure loopback host bindings. Change them if a
local port is already occupied.

`VITE_API_BASE_URL` should remain `/api` for the standard same-origin frontend.

Then create the key sets. Running `./setup.sh` once `.env` is complete (answer
`no` to reconfigure) generates exactly these; by hand, write one pair per set
into `relayhall.keys.env` with mode `600`, using the formats `.env.example`
documents:

```bash
umask 077
d=$(date -u +%Y%m%d)
k() { printf "%s='{\"%s\":\"%s\"}'\n%s=%s\n" "$1" "$3" "$4" "$2" "$3"; }
{
  k RELAYHALL_CREDENTIAL_KEYS RELAYHALL_CREDENTIAL_ACTIVE_KEY "credential-$d" "$(openssl rand -base64 32)"
  k RELAYHALL_TELEMETRY_PEPPERS RELAYHALL_TELEMETRY_ACTIVE_PEPPER "telemetry-$d" "$(openssl rand -base64 32)"
  k RELAYHALL_KNOWLEDGE_HANDLE_KEYS RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY "handle-$d" "$(openssl rand -base64 32)"
  k RELAYHALL_KNOWLEDGE_ASSERTION_KEYS RELAYHALL_KNOWLEDGE_ASSERTION_ACTIVE_KEY "assertion-$d" \
    "$(openssl genpkey -algorithm ed25519 -outform DER | openssl base64 -A)"
} > relayhall.keys.env
```

## 3. Build and start

```bash
docker compose up -d --build --wait
```

First startup can take several minutes. PostgreSQL loads the fresh baseline,
then the backend applies active forward migrations **before** opening its
listener. A migration error therefore fails the backend closed.

Inspect status and bounded logs:

```bash
docker compose ps
docker compose logs --tail=100 relayhall-db relayhall-backend relayhall-frontend
```

Expected: all three services are running and healthy.

## 4. Verify the installed path

```bash
curl --fail http://localhost:8082/health
curl --fail http://localhost:8082/api/health
```

The first response proves the frontend container is serving. The second travels
through nginx's same-origin `/api` proxy and proves the browser-to-backend path.

Open <http://localhost:8082/dashboard/> in a browser on the Docker host.
For access from another machine, configure an HTTPS reverse proxy and set
`CORS_ORIGIN` and `RELAYHALL_PUBLIC_API_URL` to that exact HTTPS origin first;
see [Domain and TLS](../DEPLOYMENT.md#domain-and-tls). Use HTTPS for both
first-run setup and later Account sign-ins. A plain HTTP LAN address or
hostname does not support the Secure session cookie, even when health checks
pass, and the sign-in screen says so. If first run already created an Account
there, keep the database and sign in with that Account's credentials after
HTTPS is ready.

A deployment with no administrator yet meets the **first-run step**: it asks for
an account name, a display name and a password, creates that person as the local
administrator, and signs them in. That is the account to use from then on. The
step disappears the moment it succeeds, and a second attempt is refused.

The dashboard password you entered during setup remains as **break-glass**: a
permanent way in that no configuration can disable, for the day single sign-on
breaks or an administrator locks themselves out. It is not an everyday login.
Using it while an administrator account exists is recorded in the audit ledger
and announced on the dashboard. The same holds for the CLI: plain
`relayhall login` is that break-glass sign-in (scope `root`), not the way to
work every day.

### Connect your first agent or the CLI

Agents and the CLI act through a **Connector credential**, an `rh_` credential
of a Connector registered under your Account. Accounts themselves hold no
credential. In the dashboard use **Connect your agent** (My connections); from
the CLI:

```bash
relayhall login --account <your handle>
relayhall connectors create --name "My laptop CLI"
export RELAYHALL_TOKEN=<the rh_ credential it shows once>
relayhall whoami
```

See [Using an external harness](../README.md#using-an-external-harness) and
[connector-onboarding.md](connector-onboarding.md).

### Optional: single sign-on and knowledge search

- Single sign-on (for example Microsoft Entra ID) needs
  `RELAYHALL_PUBLIC_API_URL`, which `./setup.sh` writes only for `https`; see
  [Before you connect an identity provider](principals.md#before-you-connect-an-identity-provider).
- Search over your own documents and notes, including Search by Meaning, comes
  from the default knowledge connector, RelayBrain, installed beside the stack.
  Its host needs root, systemd and rootful Docker Engine (not rootless, not
  Docker Desktop) and about 1.5 hours of soaks; `./setup.sh
  --with-default-knowledge` checks the host and prints the steps. See
  [Knowledge search over your own documents](../README.md#knowledge-search-over-your-own-documents-optional)
  and [INSTALL-FOR-AGENTS.md](../INSTALL-FOR-AGENTS.md).

## 5. Create a first backup

```bash
./database/backup.sh
```

The compressed dump is written to `./backups` by default and is not stored in
the database volume. Copy production backups to separate durable storage.

Test restores on a disposable deployment before declaring a recovery process:

```bash
./database/restore.sh ./backups/relayhall_YYYYMMDD_HHMMSS.sql.gz
```

The restore helper takes a safety backup, stops the API, restores with
`ON_ERROR_STOP`, and restarts the API so forward migrations run again.

## Stop, reset, or use a second local stack

```bash
docker compose down              # preserve PostgreSQL volume
docker compose down --volumes    # destructive reset
```

Compose resources are project-scoped, and the shipped file names the project
`relayhall`. To run another copy on the same Docker host, set a unique project
name and unused host ports in its `.env` before its first start
(`COMPOSE_PROJECT_NAME` in `.env` overrides the name in the file), and match
`CORS_ORIGIN` to its frontend port:

```dotenv
COMPOSE_PROJECT_NAME=relayhall-test
POSTGRES_HOST_PORT=55432
BACKEND_PORT=53001
FRONTEND_PORT=58082
CORS_ORIGIN=http://localhost:58082
```

See [Running a second stack](../DEPLOYMENT.md#running-a-second-stack-on-one-docker-host).

## Production ingress

The shipped stack binds host ports to `127.0.0.1`. RelayHall does not ship a
reverse proxy or TLS automation. Put your deployment's nginx, Caddy, Traefik,
load balancer, or tunnel in front of the frontend port and preserve
`/dashboard/`, `/api/`, and `/ws` routing.

Read [DEPLOYMENT.md](../DEPLOYMENT.md) and [seams.md](seams.md) before exposing a
host.

## Troubleshooting

### Required variable error

Run `docker compose config --quiet`. If it reports a required value, rerun
`./setup.sh` or correct `.env`.

### A port is already allocated

Change the relevant host port in `.env`, then rerun `docker compose up -d`.
Internal container ports do not change.

### Backend is unhealthy

```bash
docker compose logs --tail=200 relayhall-backend
docker compose ps
```

Migration, database authentication, and missing mounted configuration errors are
shown before the listener opens.

### Start over from an empty database

Only on a disposable or fully backed-up installation:

```bash
docker compose down --volumes
docker compose up -d --build --wait
```

## Next steps

- [Deployment and upgrades](../DEPLOYMENT.md)
- [Architecture](PROJECT-OVERVIEW.md)
- [API](api.md)
- [Terminology](terminology.md)
- [Plugin boundary](plugin-development.md)
- [Observability boundary](observability.md)
- [Database operations](../database/README.md)
