# syntax=docker/dockerfile:1

# ───────────────────────── Stage 1: builder ─────────────────────────
# Toolchain completa (devDeps incluidas) para compilar. Se descarta entero:
# nada de este stage llega a la imagen final salvo lo que copiemos explícito.
FROM node:24-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS builder
WORKDIR /app

# Manifiestos primero: la capa de npm ci se cachea mientras no cambien las
# dependencias, aunque cambie el código (orden cache-friendly).
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# npm ci, no install: versiones exactas del lockfile + verificación de hashes.
RUN npm ci

# Resto del código y build. El .dockerignore filtra node_modules/.next/sqlite.
COPY . .
# 1) compila la app            -> .next/standalone
# 2) borra la DB que el trace pudiera haber copiado (defensa en profundidad)
# 3) bundlea el entrypoint de migración (fuera del grafo de Next) -> migrate.mjs
RUN npm run build \
 && rm -rf .next/standalone/data \
 && node_modules/.bin/esbuild src/db/migrate.ts --bundle --platform=node --format=esm --outfile=migrate.mjs \
 && node_modules/.bin/esbuild scripts/statement-worker.ts --bundle --platform=node --format=esm --packages=external --outfile=statement-worker.mjs \
 && gcc -O2 -Wall -Wextra -Werror scripts/pdf-sandbox.c -o pdf-sandbox

# ───────────────────────── Stage 2: runtime ─────────────────────────
# Arranca limpio desde la misma base pinneada: sin toolchain, sin devDeps,
# sin código fuente. Solo el artefacto compilado.
FROM node:24-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d
WORKDIR /app

# Modo producción + binding explícito en 0.0.0.0 (server.js lee HOSTNAME/PORT;
# fijarlo evita que un HOSTNAME heredado deje el server inalcanzable).
ENV NODE_ENV=production \
    HOSTNAME=0.0.0.0 \
    PORT=3000

# La imagen base trae paquetes Debian con parches pendientes y un npm/yarn
# global que la app nunca usa (arranca con `node` directo). Aplicamos las
# actualizaciones de seguridad de Debian y retiramos los gestores de paquetes:
# menos superficie y menos CVEs que no son alcanzables pero sí reportados.
# Trade-off: `apt-get upgrade` hace que dos builds del mismo commit en días
# distintos puedan diferir en paquetes del SO; el digest de la imagen final
# sigue siendo lo que se aprueba y despliega.
# Invalida solo esta capa de parches OS una vez por día UTC cuando CI pasa
# OS_PATCH_DATE=YYYY-MM-DD (mismo valor en build+scan y push dentro del mismo
# run, preservando la paridad del artefacto escaneado y la caché del builder).
ARG OS_PATCH_DATE=0
RUN : "${OS_PATCH_DATE}" \
 && apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*

# Solo los artefactos del builder. standalone no incluye static/ ni public/:
# hay que copiarlos aparte.
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static     ./.next/static
COPY --from=builder /app/public           ./public
COPY --from=builder /app/migrate.mjs      ./migrate.mjs
COPY --from=builder /app/statement-worker.mjs ./statement-worker.mjs
COPY --from=builder /app/pdf-sandbox ./pdf-sandbox
COPY --from=builder /app/node_modules/pdfjs-dist ./node_modules/pdfjs-dist
COPY --from=builder /app/scripts/install-provider-secret.mjs ./install-provider-secret.mjs

# El dir de datos es propiedad del usuario sin privilegios; el volume montado
# ahí hereda esta propiedad. El resto del código queda de root y node solo lo
# lee: ni con RCE puede reescribir su propio código.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

EXPOSE 3000
# Migra (idempotente) y arranca. node directo, sin npm. El compose de prod
# override-ea este CMD para sumar el guard de BUDGETSPIN_AUTH_SECRET.
CMD ["sh", "-c", "node migrate.mjs && node server.js"]
