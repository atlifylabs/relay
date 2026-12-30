# atlify-iroh — Workspace Agent Rules

## Git Identity & Privacy (MANDATORY)

- **ALWAYS** author and commit strictly as `kongeskog <330192975+kongeskog@users.noreply.github.com>`. Never use any personal name, Linux username, or personal email.
- **NEVER** include any personal name, Linux username, personal email address, or host home-directory filesystem paths in source files, scripts, docs, configs, Cargo/build artifacts, or commit messages.
- **NEVER** commit SSH private keys (`*.pem`, `*.key`), `state/`, `.env`, or rendered configs containing secrets.
- For server-side ACME/TLS contact addresses, use only `admin@atlify.com` (never a personal email).
- Before every commit or push, scan all staged files and commit metadata to verify zero personal identifiers, home-directory paths, or private keys are present.
