# Docker / VPS

The application can run as one instance on a Linux VPS. React, NestJS and Rust are packaged in one image, with Caddy providing HTTPS. This is a shared workspace for an owner or trusted team: one account, shared sessions and access to the server's network. Per-user data isolation and a multi-tenant SaaS model are not implemented.

## First launch

You need Docker Engine with Compose v2, a domain whose DNS A/AAAA records point to the VPS, and inbound TCP ports 80/443. Do not create an AAAA record unless IPv6 is configured. At least 4 GB RAM is recommended for compiling Rust; Compose limits the running application to 2 GB. On a small VPS, build the image on another machine or in CI.

From the repository root on the VPS:

~~~sh
cp .env.example .env
# Set the actual APP_DOMAIN and APP_USER in .env.
mkdir -p secrets
chmod 700 secrets
docker run --rm node:24-bookworm-slim node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' > secrets/app_password.txt
# The file is bind-mounted into a container running as node (UID 1000).
# The private secrets directory protects it on the host; UID 1000 must be able to read the file.
chmod 644 secrets/app_password.txt

docker compose up -d --build
docker compose ps
docker compose logs --tail=100 app proxy
~~~

Open https://your-domain. The browser asks for APP_USER and the password in secrets/app_password.txt, which you can inspect locally with cat. Do not use a database password as the application password. The password is not stored in the image or .env; it is passed as a Compose secret and not exposed in child-process arguments. .env and secrets/ are excluded from Git and the Docker build context.

Caddy obtains and renews certificates automatically. The API is not published on a host port; access goes through HTTPS. Do not expose port 3000 publicly. Built-in authentication uses HTTP Basic, so external access must use HTTPS. You can further restrict VPS access with a VPN or network rules.

## Database connections

Rust runs inside the container. Discovery sees processes and ports in that container, rather than on the user's computer or in neighboring containers. localhost / 127.0.0.1 in a connection form refers to the application container. For a database in another container, use its service DNS name on a shared Docker network. For a database on another server, use an address reachable from the application container. You can edit the address in the import form after source upload.

A database on the user's computer is reachable from the cloud only through a configured private network/VPN and database access rules. MongoDB connections also originate from the VPS. Do not expose a database port to the whole internet for an import. Server discovery and credential checking are separate operations.

## Data and restarts

- The sessions volume holds temporary copies of uploaded table, memo and CDX files only while their session exists. Nothing is restored after a restart: on startup, shutdown, a new upload, page close, two idle hours or **Clear data**, the files are overwritten and deleted (see Privacy in README.md). Do not point `DBF_SESSION_DIR` at a folder used for anything else; only the app's own entries are wiped, but the folder is not meant for other files.
- Database passwords stay in form/running-task memory and are not saved in session metadata. Caddy certificates are stored in caddy_data; caddy_config holds its working configuration.
- Import states stay in server memory. Do not update or restart the application during a transfer. After an interrupted import, inspect the destination before retrying: MySQL/MongoDB may contain partial changes. A new instance does not resume the task automatically.
- Run one application replica. Multiple processes do not synchronize jobs or session changes.
- A table-file session accepts up to 1 TB (1,000,000,000,000 bytes) of DBF, memo and CDX files combined. Caddy allows an extra 1 MiB of multipart headers on that upload route and keeps the 128 MB limit elsewhere. Uploads stream into the sessions volume. Leave enough disk space for the source files and any concurrent sessions. Incomplete uploads are cleaned up and the gateway rejects an upload after two minutes without data.
- The activity console keeps the last 2000 browser events and exports .log files. It is not a centralized audit log. Server logs are available through docker compose logs and rotate across three 10 MB files.

To update, wait for imports to finish, then run docker compose build and docker compose up -d (with APP_IMAGE: change the version, then docker compose pull app and docker compose up -d --no-build). Sessions are preserved. Do not use docker compose down -v when you want to retain data: -v deletes volumes.

Back up sessions after completing imports:

~~~sh
docker compose stop app
docker compose run --rm --no-deps app tar -C /data/sessions -czf - . > sessions-backup.tar.gz
docker compose start app
~~~

The archive contains source source data. Restrict access to it and verify restore procedures on a separate instance.

## Released images

Every release also publishes the image to GitHub Container Registry, built and tested by CI, so the VPS does not need to compile Rust. Set the version in .env:

~~~sh
APP_IMAGE=ghcr.io/furaiwave/migration:0.2.1
~~~

Then start or update with:

~~~sh
docker compose pull app
docker compose up -d --no-build
~~~

Without APP_IMAGE, Compose builds the image from the repository as before.

## Web process configuration

| Variable | Purpose |
| --- | --- |
| PUBLIC_ORIGIN | The sole interface origin, e.g. https://migration.example.com; Compose derives it from APP_DOMAIN |
| APP_USER | Login for the shared workspace |
| APP_PASSWORD_FILE | Password file path; /run/secrets/app_password in Compose |
| APP_PASSWORD | Alternative to a secret file when using an external secrets manager; cannot be combined with APP_PASSWORD_FILE |
| HOST / PORT | Listening address; the image uses 0.0.0.0:3000 |
| DBF_CLIENT_DIR | Absolute path to the built interface |
| DBF_SESSION_DIR | Absolute path to a writable session directory |
| DBF_CONNECTOR_BIN | Absolute path to the compiled Rust executable |

The web process refuses to start without credentials, a valid origin, the interface, the Rust module or an accessible session directory. The password must contain 16–8192 UTF-8 bytes with no control characters. GET /healthz returns only process status without authentication; it does not check database availability.

To run web mode locally without Docker, build native/db-connector, build client with VITE_API_BASE=/ and VITE_DEPLOYMENT=cloud, then build migration-gateway. Set the variables above and run npm run start:web in migration-gateway. HTTP is suitable for loopback testing; use an HTTPS proxy for external access.

## Verification

- npm test -- --runInBand in migration-gateway checks the API, configuration, authentication and safe file serving.
- npm run test:web in that directory, after building the client, server and Rust module, checks actual startup, authentication, TCP diagnostics, source upload and recovery after restart, including corrupted sessions and Windows paths.
- .github/workflows/cloud.yml builds the Linux Docker image, runs Rust tests, checks Compose/Caddy configuration and smoke-tests the image as an unprivileged user with a read-only filesystem. The workflow does not publish or deploy anything.

Docker was not available in the development environment. The web process was checked locally; verify the Linux image build and Caddy by running the Cloud checks workflow or docker compose build on the VPS.

Configuration references: [Docker multi-stage builds](https://docs.docker.com/build/building/multi-stage/), [Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets/), [Caddy HTTPS](https://caddyserver.com/docs/automatic-https).
