# BudgetSpin — Bitácora de obstáculos

> Agent-readable mirror of `BITACORA-OBSTACULOS.html`. Keep both in sync.
> Problemas no triviales que encontramos y resolvimos, con causa raíz, evidencia
> y lección. Estructura de cada entrada: contexto → síntoma → evidencia → causa
> raíz → comportamiento esperado → resolución → lección.

## OBS-001 — Árbol de `node_modules` corrupto: tipos fantasma y `Permission denied`
Fase 1 · CI · Integridad del entorno · Resuelto · 2026-06-09 · `node_modules/`

- **Contexto:** preparar el entorno local para typecheck/tests antes del pipeline de CI.
- **Síntoma:** `rm -rf node_modules` fallaba con `Permission denied`; typecheck tiraba `Cannot find type definition file for 'chai 2'` — tipos inexistentes en deps declaradas.
- **Evidencia:** carpetas duplicadas con sufijo ` 2` (`@types/chai 2`, etc.) dentro de `node_modules` (firma de install interrumpido/concurrente); directorios con permisos no-propios que bloqueaban el borrado.
- **Causa raíz:** instalación npm corrupta. TypeScript levantaba los `@types/* 2` como definiciones válidas y se quejaba del paquete real ausente — definiciones fantasma, no problema del código.
- **Esperado:** árbol de deps limpio y reproducible, reconstruido desde el lockfile.
- **Resolución:** `sudo rm -rf node_modules && npm ci`. `npm ci` reconstruye bit a bit desde `package-lock.json`, sin re-resolver rangos.
- **Lección:** ante tipos fantasma o módulos que "no existen", sospechar del árbol antes que del código. Sufijo ` 2` = install corrupto/concurrente. `npm ci` da árbol determinista; `install` no. Seguridad: un install no determinista es riesgo de integridad — no sabés qué vas a ejecutar.

## OBS-002 — OOM en los tests: bug de timezone en `addMonths` → loop infinito
Fase 1 · CI · Clase de bug: timezone · Resuelto · 2026-06-09 · `src/finance/dates.ts` · `09405ff`

- **Contexto:** dejar verde la suite de Vitest antes de meterla como gate en CI.
- **Síntoma:** `FATAL ERROR: JavaScript heap out of memory` en `repository.test.ts`; Node consumía toda la RAM.
- **Evidencia:** aislando con `-t` y `--reporter=verbose`, el crash header reveló que el test que crasheaba era el #10 (`calculatePlanProjection`), no el #6 que sugería el output. El run compuesto ocultaba el test real.
- **Causa raíz:** `addMonths` construía la fecha con `Date.UTC(...)` pero la leía con getters de hora local. En UTC−3 era un no-op: devolvía el mismo mes → `monthsInclusive` nunca llegaba al final → loop infinito → OOM.
- **Esperado:** `addMonths` independiente de la TZ del host.
- **Resolución (2 capas):** (A) construir y leer la fecha en UTC + tests de regresión TZ-independientes en `tests/dates.test.ts`. (B) `TZ: America/Montevideo` en `ci.yml` — los runners corren UTC por default y habrían dejado pasar el bug.
- **Lección:** runners en UTC esconden una clase entera de bugs de timezone; verde en CI ≠ correcto en tu zona. El síntoma (OOM) puede estar lejos de la causa (aritmética de fechas). Tests aislados exponen lo que el run compuesto oculta.

## OBS-003 — Pinnear una Action por SHA: el tag anotado no es el commit que corre
Fase 1 · CI · Supply chain · Resuelto · 2026-06-10 · `.github/workflows/ci.yml`

- **Contexto:** pinnear las Actions por SHA (no tags mutables) para cerrar el vector tipo `tj-actions/changed-files` (2025): un repo de Action comprometido puede mover un tag a código malicioso.
- **Síntoma:** el SHA "obvio" del tag `v6.0.3` de `actions/checkout` no era el commit que ejecuta la Action.
- **Evidencia:** `v6.0.3` es un tag **anotado** → apunta a un objeto tag con hash propio (`9f69817…`), no a un commit. El commit dereferenciado — el que corre — es otro (`df4cb1c…`).
- **Causa raíz:** en git un tag anotado es un objeto propio con su SHA. Lo que ejecuta la Action es el commit al que apunta, no el objeto tag.
- **Resolución:** dereferenciar el tag al commit y pinnear ese: `uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3`. El comentario legible es para humanos; el SHA es la verdad inmutable.
- **Lección:** pinnear por SHA es la defensa contra el repunte malicioso de tags — pero hay que pinnear el commit correcto. Tag anotado vs lightweight muerde justo acá. El SHA es content-addressed (no repunteable); el tag es puntero mutable.

## OBS-004 — Gitleaks devolvía 403 en eventos `pull_request`
Fase 1 · CI · Least privilege · Resuelto · 2026-06-10 · job `secrets-scan` en `ci.yml`

- **Contexto:** el workflow declaraba `permissions: contents: read` global (least privilege: zerea los scopes no mencionados). El job de gitleaks falló en el primer `pull_request`.
- **Síntoma:** `gitleaks-action` devolvía 403 al listar los commits del PR vía API.
- **Evidencia:** header de la respuesta `x-accepted-github-permissions: pull_requests=read` — nombra el permiso faltante.
- **Causa raíz:** declarar `contents: read` a nivel workflow pone todo lo demás en `none`, incluido `pull-requests`. En `pull_request`, gitleaks lista commits por API → necesita `pull-requests: read`.
- **Esperado:** cada job con exactamente los permisos que usa.
- **Resolución:** override a nivel de job solo en `secrets-scan` (`contents: read` + `pull-requests: read`); los otros dos mantienen el default estricto. Además `GITLEAKS_ENABLE_COMMENTS: "false"` (comentar necesitaría `pull-requests: write`).
- **Lección:** `permissions:` zerea lo no mencionado — ese es el objetivo, pero hay que conceder explícito lo que cada job usa. El override por job mantiene el principio sin abrir todo. Los headers de error bien diseñados dan el permiso exacto: leer la evidencia en vez de abrir scopes de más.

## OBS-005 — La branch protection no se enforzaba en repo privado del plan Free
Fase 1 · CI · Control de cambios · Resuelto (con decisión) · 2026-06-11 · Ruleset `protect-main`

- **Contexto:** configurar protección de `main` vía Ruleset (requerir PR + 3 checks, sin bypass).
- **Síntoma:** el ruleset se creaba con warning de que no se enforzaría.
- **Evidencia:** aviso de la UI + docs: rulesets/branch protection en repos privados requieren Team/Enterprise; en Free solo enforzan en repos públicos.
- **Causa raíz:** limitación de plan, no de config. El ruleset existía pero era decorativo.
- **Esperado:** push directo a `main` y merge sin checks físicamente bloqueados, no por disciplina.
- **Resolución:** hacer el repo **público**, tras auditar el historial limpio (sin secrets — apoyado en gitleaks de OBS-004 y la higiene de `.gitignore` de Fase 0). Extra: code scanning con SARIF gratis es solo para públicos.
- **Lección:** algunas features de enforcement están detrás de un paywall — conocer el límite del plan antes de diseñar el control. Antes de publicar, auditar el historial: lo commiteado es para siempre. La verificación "no hay secrets" va ANTES de publicar.

## OBS-006 — Dependabot: conflictos seriales de lockfile en cascada
Fase 1 · CI · Mantenimiento de deps · Resuelto · 2026-06-11 · `.github/dependabot.yml` · PR #7

- **Contexto:** Dependabot abrió varios PRs de actualización a la vez.
- **Síntoma:** al mergear uno, los otros pasaban de ✓ a ✗.
- **Evidencia:** cada PR edita `package-lock.json`; tras mergear el primero, los demás quedaban desactualizados vs `main` → conflicto. El modo estricto del ruleset lo amplificaba.
- **Causa raíz:** problema estructural N²: N PRs tocando el mismo archivo compartido (el lockfile) → conflictos en cascada al mergear de a uno.
- **Resolución (arquitectónica):** `groups` en `dependabot.yml` — un grupo `npm-minor-patch` (todas minor/patch en UN PR) y un grupo `actions`. Un PR, un cambio de lockfile, cero conflicto serial.
- **Lección:** cuando varios cambios automáticos tocan un archivo compartido, agruparlos resuelve en la arquitectura; mergear rápido o rebasear a mano es un parche que no escala. El modo estricto es correcto pero amplifica el patrón → agrupar, no relajar el control.

## OBS-007 — ESLint 10 incompatible con `eslint-config-next`
Fase 1 · CI · Mantenimiento de deps · Decisión consciente: no mergear · 2026-06-11 · PR #5 (abierto)

- **Contexto:** Dependabot propuso el major ESLint 10.
- **Síntoma:** el PR quedaba en rojo; el step de lint rompía con la config de Next.
- **Causa raíz:** `eslint-config-next` aún no soporta ESLint 10 — incompatibilidad de major entre un peer y el nuevo major.
- **Resolución:** dejar el PR #5 **abierto** como recordatorio vivo de upgrade pendiente de soporte upstream. Mismo criterio con TypeScript 6 (PR #10) y `@types/node` 25.
- **Lección:** no todo lo que Dependabot propone se mergea: los majors pueden romper peers. El PR abierto es un recordatorio barato y visible; la decisión "esperar a upstream" queda documentada. Tensión parches ↔ estabilidad: un major apurado rompe más de lo que arregla.

## OBS-008 — El trace de `standalone` filtró la base de datos de desarrollo al artefacto
Fase 2 · Imagen hardened · Supply chain / fuga de datos · Resuelto (capas A + B aplicadas) · 2026-06-13 · `next.config.ts`, `src/db/client.ts`

- **Contexto:** activamos `output: "standalone"` (primer paso de Fase 2). El file tracing recorta `.next/standalone/` a lo que la app alcanza en runtime (319 paq/503 MB → 12/38 MB).
- **Síntoma:** apareció `.next/standalone/data/budgetspin.sqlite` — la DB de dev con datos sembrados.
- **Evidencia:** los `.nft.json` de casi todas las rutas listan `data/budgetspin.sqlite` como dependencia (nft la decidió incluir); mtime = build time (es una copia hecha en el build); contenido con tablas sembradas (`users`, `currencies`, …) = la DB real.
- **Causa raíz:** `@vercel/nft` hace análisis estático de operaciones de filesystem. Vio la ruta literal de `src/db/client.ts` (`path.join(process.cwd(), "data", "budgetspin.sqlite")`) y la trató como asset a hornear. No distingue asset estático (`config.json`, `.wasm`) de estado mutable de runtime (una DB): en el código las dos se ven igual (`fs.read(path)`).
- **Esperado:** imagen inmutable y stateless; la DB vive en el volume (`budgetspin-prod-data:/app/data`), la crea `db:migrate` al arrancar, persiste entre deploys. El `data/` de la imagen debe estar vacío.
- **Por qué `.dockerignore` no alcanza:** solo afecta el build context (`COPY . .`), no el `COPY --from=builder` entre stages, donde la sqlite ya vive dentro de standalone. Mitigación, no fix.
- **Resolución (2 capas):** (A, aplicado) `outputFileTracingExcludes: { "*": ["data/**"] }` en `next.config.ts` — corrige en la fuente; verificado que `.next/standalone/data` desaparece. (B, aplicado) `rm -rf .next/standalone/data` en el stage builder del Dockerfile — red determinista por si A falla o cambia la versión de Next.
- **Lección:** las herramientas de build que "ayudan" copiando assets pueden arrastrar estado mutable. Distinguir asset de build vs estado de runtime es central en contenedores inmutables. Defensa en profundidad: corregir en la fuente y poner una red determinista. El `.dockerignore` no cubre lo que pasa entre stages. Verificar, no asumir.

## OBS-009 — Anda local, falla en CI: el Dockerfile copiaba `public/`, que git no versiona por estar vacía
Fase 3 · CI · Reproducibilidad del build · Resuelto · 2026-06-22 · `public/`, `Dockerfile`

- **Contexto:** primera corrida del job `image` en CI (Fase 3, PR #15) — el build de la imagen en el runner de GitHub, no en la Mac.
- **Síntoma:** el build falla en el stage final con `failed to compute cache key: failed to calculate checksum of ref ...: "/app/public": not found`. El mismo Dockerfile buildeaba bien en local.
- **Evidencia:** `git ls-files public/` devolvió **vacío** (git no tiene archivos de esa carpeta); `public` no está en `.dockerignore` ni `.gitignore`; local sí tiene la carpeta en disco (vacía).
- **Causa raíz:** **git no versiona carpetas vacías.** `public/` sin archivos commiteados → no existe en el checkout de CI → `COPY . .` no la trae al builder → `COPY --from=builder /app/public` falla. Local funciona porque la carpeta existe en disco (build context), aunque vacía.
- **Esperado:** el build de CI = el local; el Dockerfile asume que `public/` existe (Next sirve assets estáticos desde ahí).
- **Resolución:** mover `favicon.svg` a `public/` (contenido real + su lugar correcto para una app web) + un `.gitkeep` como red de seguridad para versionar la carpeta aunque quede vacía.
- **Lección:** git no versiona carpetas vacías → un `COPY` de una carpeta potencialmente vacía rompe solo en CI. "Anda local, falla en CI" casi siempre = diferencia entre tu working tree (disco) y lo que git versiona; verificar con `git ls-files`, no con `ls`. El CI buildea desde git, no desde tu disco: si git no lo tiene, no existe para el pipeline.

## OBS-010 — Navegación móvil y edición dentro de tablas anchas
Interfaz · Móvil · Resuelto en copia de prueba · 2026-11-08 · `app/globals.css`, `app/components/MobileNav.tsx`

- **Contexto:** el menú recibió ocho secciones y las filas de ingresos y gastos se editan dentro de una tabla.
- **Síntoma:** la navegación ocupaba dos filas y el formulario de edición quedaba en una tabla que requería desplazamiento horizontal. En páginas cortas había un espacio vacío entre cabecera y contenido.
- **Evidencia:** revisión visual en un viewport de celular con datos sintéticos y medición del alto de las filas del grid. El formulario de gasto se guardó después de cambiar a tarjetas.
- **Causa raíz:** el menú móvil dependía de una estructura dimensionada para menos secciones; las tablas conservaban un ancho mínimo y el grid distribuía el espacio libre entre filas automáticas.
- **Esperado:** navegación accesible en una fila, edición legible y contenido alineado debajo de la cabecera.
- **Resolución:** cuatro accesos principales y menú adicional; registros recurrentes como tarjetas y formularios de ancho móvil; filas del shell `auto 1fr`. Las tablas mantienen su presentación en escritorio.
- **Lección:** verificar con datos y formularios abiertos, no solo con pantallas vacías; medir cada región ayuda a distinguir desbordamiento de distribución del grid.

## OBS-011 — Un solo aviso ilegible bloqueaba el cursor y frenaba todas las importaciones siguientes
Importación de correo · IMAP/Gmail · Disponibilidad · mensaje envenenado · Corregido en código, sin verificar · 2026-11-10 · `src/ingest/ingest-itau.ts`, `src/ingest/imap.ts`, `src/ingest/gmail.ts` · `8b56d77` (rama `claude/feature-conciliacion`, sin mergear)

- **Contexto:** la importación de avisos Itaú lee el buzón por ventanas de 500 UID y guarda el avance (`UIDVALIDITY` + último UID) en `ingest_cursors` **solo después** de procesar la ventana completa, para no perder mensajes si algo falla a mitad de ventana.
- **Síntoma:** deducido del código anterior al fix (no hay registro en el repo de una corrida real que lo mostrara): si un aviso candidato tenía una moneda no configurada, más decimales que la moneda, un monto inválido, o pesaba más de 1 MiB / llegaba incompleto, la corrida entera fallaba. El cursor no avanzaba, cada disparo siguiente releía la misma ventana y volvía a fallar con el mismo mensaje. Ningún aviso posterior se importaba.
- **Evidencia (diff del commit):** antes, `processMessage` lanzaba `Error` genérico para moneda/precisión/monto y el `catch` del bucle solo absorbía `UnrecognizedNoticeError`; `fetchRecentMail` lanzaba `IMAP UID … missing, incomplete or exceeds size limit.` y cortaba la ventana; `saveIngestCursor(...)` corre después del bucle, así que una excepción adentro impide guardarlo. Mensaje de `8b56d77`: "Quarantine per-message failures … and let the cursor advance; only provider and connection errors abort a pass."
- **Causa raíz:** no se separaban los errores **propios de un mensaje** (formato, monto, tamaño) de los **propios de la corrida** (conexión, credencial, proveedor). Un error de datos tratado como error de infraestructura convierte un mensaje malo en un bloqueo permanente (patrón "mensaje envenenado").
- **Esperado:** el mensaje que no se puede importar queda apartado con un motivo, el resto de la ventana sigue y el cursor avanza; solo una falla del proveedor o de la conexión aborta la corrida.
- **Resolución (sin verificar):** (A) las fallas por mensaje pasan a `UnrecognizedNoticeError` con motivo fijo (`unconfigured_currency`, `unsupported_precision`, `invalid_amount`, `non_positive_amount`, `unrecognized`); el fetcher informa `oversized` / `incomplete` en vez de lanzar; se guarda solo UID + motivo, nunca el cuerpo, y se reintenta en lotes de 20. (B) Gmail: un mensaje con 404 después de listado se salta y el checkpoint de la página igual se guarda; `ingest_runs` guarda un texto fijo (con el código HTTP), no el mensaje del proveedor. Mientras haya algo en cuarentena la corrida queda con `status = 'error'` y "Unrecognized notices retained for review.".
- **Nota posterior (2026-11-10):** la ruta Gmail API / OAuth se eliminó después de este fix; la importación usa solo IMAP. La parte (B) y `src/ingest/gmail.ts` ya no existen. Para IMAP, `ingest_runs` guarda el texto fijo "IMAP synchronization failed.".
- **Lección:** un checkpoint solo puede avanzar más allá de un mensaje si su falla quedó registrada en otro lado (cuarentena con localizador + motivo = dead-letter queue mínima). Clasificar errores por dueño (mensaje vs. corrida) antes de decidir abortar. Seguridad: el correo es entrada no confiable; guardar solo códigos fijos evita que datos externos terminen en la base o en logs. Estado honesto: mergeado a main en el PR 58 y desplegado el 2026-11-10; lint, typecheck, la suite de tests (126) y el build de producción pasaron con Node 24 el 2026-11-10 sobre el commit `b71b5de`; no se comprobó contra datos reales del banco ni de Splitwise.

## OBS-012 — La migración de crédito/débito fallaba con `disk I/O error` solo sobre el disco del servidor
Base de datos · SQLite/btrfs · Integridad de datos · Resuelto, verificado en copia de producción · 2026-11-14 · `src/db/repository.ts` (`migrate()`)

- **Contexto:** la release de `payment_method` (PR 72) agrega una columna con `CHECK` a `transactions` y completa una vez las compras ya importadas (con tarjeta → crédito, sin tarjeta → débito). Para que una interrupción no dejara filas sin completar, el `ALTER` y el `UPDATE` iban en una sola transacción.
- **Síntoma:** el ensayo previo al deploy (copia de solo lectura de producción migrada con la imagen candidata) terminó con `candidate migration failed`. El log mostraba `cannot rollback - no transaction is active`, que tapaba el error real. Producción no se tocó.
- **Evidencia:** reproduciendo paso a paso en copias de la base: `BEGIN` ok → `ALTER` ok → `UPDATE` **`disk I/O error`** (la transacción queda cerrada), 3 de 3 veces. Con la base en WAL: transacción + `CHECK` sobre **btrfs** falla; la misma transacción sobre **tmpfs** anda; sin `CHECK` anda; sin transacción anda; con journal `DELETE` anda. SQLite 3.53.1 (Node 24 de la imagen).
- **Causa raíz:** combinación de SQLite 3.53.1 en modo WAL sobre btrfs con `ALTER … ADD COLUMN … CHECK` seguido de `UPDATE` en la misma transacción. Mecanismo interno no determinado (hecho: condiciones reproducibles; el porqué dentro de SQLite queda sin verificar).
- **Esperado:** agregar la columna y completar las compras viejas sin errores, y que una interrupción no deje el completado a medias.
- **Resolución:** sin transacción y **reanudable**: `ALTER` (idempotente) y `UPDATE … WHERE payment_method IS NULL` corren por separado, y al final se graba la marca `payment_method_backfill` en una tabla nueva `schema_migrations`. Si el proceso se corta antes de la marca, el próximo arranque completa lo que falta. `migrate.mjs` corre antes del servidor, así que ninguna importación se intercala. Verificado en copia de producción sobre btrfs: migración ok, chequeo estricto ok (solo cambian la columna y la marca), 394 crédito / 45 débito / 40 transferencias sin método, `integrity_check` ok, y la imagen anterior migra encima sin cambiar nada.
- **Lección:** el ensayo sobre una copia real, en el mismo disco y con la misma imagen, es lo que detectó esto: los tests en otro sistema de archivos pasaban. Cuando un `ROLLBACK` falla, el error visible no es el original: reproducir paso a paso. Atomicidad no es la única forma de integridad: un paso idempotente con marca de completado logra lo mismo sin depender de un comportamiento frágil.

## OBS-013 — Los reembolsos de la tarjeta se importaban como compras
Importación de correo · Itaú · Integridad de datos · Resuelto · 2026-11-14 · `src/ingest/itau-parser.ts`, `src/finance/actual-spending.ts`

- **Contexto:** la importación acepta como candidato cualquier mail de Itaú cuyo asunto contenga "aviso de consumo".
- **Síntoma:** un viaje cobrado, devuelto y vuelto a cobrar aparecía como tres compras. El gasto observado y el saldo quedaban inflados por el monto devuelto.
- **Evidencia:** en producción, el aviso "Aviso de consumo reembolsado con tarjeta de crédito" (mismo cuerpo que una compra: tarjeta, importe, comercio) estaba guardado como `kind = purchase` con monto positivo; 3 casos en el buzón.
- **Causa raíz:** el filtro por subcadena del asunto no distinguía "aprobado" de "reembolsado", y el parser leía el cuerpo igual en ambos casos. El tipo de movimiento se decidía por la forma del cuerpo, no por el asunto.
- **Esperado:** un reembolso resta del gasto en su fecha y no se empareja con Splitwise ni se vuelve recurrente.
- **Resolución:** columna `is_refund` (desde el asunto), aporte negativo en el gasto observado, etiqueta "Refund" con monto negativo en `/transactions`, sin "Make recurring". Los 3 reembolsos ya importados se marcaron releyendo sus mails.
- **Lección:** cuando un proveedor usa el mismo cuerpo para operaciones de signo opuesto, el signo vive en el asunto: clasificar por el asunto completo, no por una subcadena. Un parser tolerante que "acepta lo parecido" convierte un formato nuevo en un dato equivocado en vez de en una cuarentena.

## OBS-014 — Capa `apt-get upgrade` cacheada en CI ocultaba parches Debian y rompía el gate de Trivy
Fase 3/4 · CI / Supply chain · Integridad de artefacto · Resuelto · 2026-12-10 · `Dockerfile`, `.github/workflows/ci.yml` · `0eab94e`

- **Contexto:** PR #90 sin cambios de dependencias pasó `lint`, `typecheck`, `vitest`, `gitleaks` y `osv-scanner`, pero falló en el gate de Trivy del job `image`.
- **Síntoma:** Trivy reportó 0 CVEs en `node_modules` pero 10 hallazgos HIGH (2 CVEs corregidos upstream en Debian 12: `CVE-2026-53613` en `util-linux` y `CVE-2026-136270` en `glibc`), pese a que el stage runtime de `Dockerfile` ya ejecuta `apt-get update && apt-get upgrade -y`.
- **Evidencia:** el log de BuildKit mostró que la instrucción `#17 [stage-1 3/12] RUN apt-get update && apt-get upgrade ...` se restauró en `0.7s` desde la caché GHA (`cache-from: type=gha`) de hacía 7 días, sin ejecutar `apt-get upgrade`.
- **Causa raíz:** BuildKit cachea una capa `RUN` solo por el texto de la instrucción y su capa padre; con una base pinneada por digest y sin clave temporal, `apt-get upgrade` quedaba congelado en el estado de días atrás hasta que expirara la caché.
- **Comportamiento esperado:** refrescar parches OS periódicamente sin perder la caché del builder (`npm ci`) y garantizando que el paso `Push image to GHCR` suba exactamente las mismas capas que Trivy acaba de escanear.
- **Resolución:** se agregó `ARG OS_PATCH_DATE=0` justo antes del `RUN apt-get update && apt-get upgrade` en el stage runtime de `Dockerfile` y un paso `Compute OS patch date` (`date -u +%Y-%m-%d`) en `ci.yml` pasado como `build-args` idéntico a `Build image` y `Push image`. El siguiente run pasó Trivy con 0 CRITICAL/HIGH.
- **Lección:** `RUN apt-get upgrade` detrás de caché remota de BuildKit da falsa sensación de parcheo; una clave de caché diaria compartida entre build+scan y push mantiene tanto la frescura de parches como la paridad bit-a-bit del artefacto escaneado.

## OBS-015 — Tailscale SSH en puerto 22 saltea `authorized_keys` (`command=`) y `useradd -r` bloquea la cuenta `deploy`
Fase 4 · CD · Menor privilegio / SSH · Resuelto · 2026-12-11 · `.github/workflows/deploy.yml`, `sshd-deploy.service` en `<server>` · `ef3db0b`

- **Contexto:** activación live de CD automático desde GitHub Actions usando un nodo efímero de Tailscale (`tag:ci-deploy`) contra el usuario dedicado `deploy` con forced-command `/opt/budgetspin/deploy.sh`.
- **Síntoma:** el primer intento (`run 48802415652`) conectó por Tailscale a `<server>:22` pero devolvió `tailscale: tailnet policy does not permit you to SSH to this node`. Al mover OpenSSH a un daemon dedicado en `:2222`, el segundo intento (`run 48805442055`) devolvió `Permission denied (publickey)`.
- **Evidencia:** (1) `<server>` corría Tailscale SSH interceptando el puerto `22` en la IP de Tailscale (lo que ignora `sshd_config` y `~/.ssh/authorized_keys`, anulando `restrict,command=`). (2) `journalctl -u sshd-deploy` registró `User deploy not allowed because account is locked` porque `useradd -r` deja `!` en `/etc/shadow`.
- **Causa raíz:** abrir Tailscale SSH en el puerto `22` para `tag:ci-deploy` habría otorgado shell libre como `deploy` (grupo `docker` = equivalente a root). Además, OpenSSH rechaza login por pubkey en cuentas marcadas como bloqueadas (`!`).
- **Comportamiento esperado:** acceso humano intacto por Tailscale SSH en puerto `22`; acceso de máquina aislado en OpenSSH con doble forced-command, sin password ni shell.
- **Resolución:** se creó un daemon dedicado `sshd-deploy.service` escuchando solo en `<server-tailscale-ip>:2222` (`AllowUsers deploy`, `ForceCommand /opt/budgetspin/deploy.sh`, sin TTY/forwarding/password), se agregó `DEPLOY_PORT` validado a `deploy.yml`, se acotó la ACL Tailscale de `tag:ci-deploy` únicamente a `:2222`, se pinneó `[<server-tailscale-ip>]:2222` en `DEPLOY_KNOWN_HOSTS`, y se desbloqueó la cuenta sin password con `usermod -p '*' deploy`.
- **Lección:** nunca "arreglar" un bloqueo de Tailscale SSH abriendo una regla `ssh` para un usuario de CI con grupo `docker` si necesitás `ForceCommand`; Tailscale SSH solo intercepta el puerto `22`, así que un `sshd` mínimo en otro puerto interno conserva ambas fronteras. Y en Linux, `useradd -r` requiere `*` (no `!`) en `/etc/shadow` para aceptar pubkey SSH sin habilitar password.

## OBS-016 — Primer deploy por CD falló en backup (`EACCES /app/data/backups`) y en creación de red Docker (`address pools fully subnetted`)
Fase 4/6 · CD y Migraciones · Resiliencia / Permisos · Resuelto · 2026-12-11 · `<server>` (`budgetspin-prod-data`, redes Docker)

- **Contexto:** primera ejecución live de `/opt/budgetspin/deploy.sh` desde GitHub Actions sobre un volumen `budgetspin-prod-data` previo a Phase 2 y un host con varias redes bridge acumuladas.
- **Síntoma:** `run 48805949492` abortó con exit `3` (`EACCES: permission denied, mkdir '/app/data/backups'`). Tras crear `/app/data/backups`, `run 48807606520` y `run 48808174041` completaron backup + pull GHCR pero abortaron en `migrate` con exit `5` (`failed to create network budget-spin_ingest-internal: all predefined address pools have been fully subnetted`).
- **Evidencia:** `/app/data` en el volumen histórico seguía con dueño `root:root` `0755` mientras el contenedor corre como `node` (uid `1000`); y `docker network ls` mostró 31 redes bridge en el host, incluyendo 11 redes de laboratorios sin contenedores conectados.
- **Causa raíz:** (1) Docker no re-aplica el `chown` del `Dockerfile` sobre volúmenes nombrados preexistentes. (2) El pool por defecto de Docker alcanza su tope (~31 redes bridge) cuando se acumulan redes de laboratorios sin uso.
- **Comportamiento esperado:** `/opt/budgetspin/deploy.sh` debe crear el backup pre-deploy, levantar la red `ingest-internal` para `migrate.mjs` y recrear `app` solo si todo lo anterior pasó; ante fallo, dejar la versión anterior intacta.
- **Resolución:** se creó `/app/data/backups` (`1000:1000`, `0700`) y se ajustó el dueño de `/app/data` a `node:node`, se retiraron los schedulers viejos + `budgetspin-ingest-internal` y quirúrgicamente las 11 redes de laboratorio sin contenedores. El siguiente run (`48809618081`) completó el deploy completo en 27s (backup ok → pull → `migrate.mjs` Schema v5 → `healthy` → `GET /login 200`).
- **Lección:** los exit codes diferenciados y el diseño abort-before-`up` de `server-deploy.sh` funcionaron exactamente como se diseñó: en los tres fallos previos el servicio en producción siguió arriba sin pérdida de datos ni estado a medias.

## OBS-017 — Lectura con `O_NONBLOCK` sobre archivos iCloud Drive evictados en macOS falla con `EDEADLK` (`Errno 11`)
Ingesta de comprobantes · Cliente Mac · macOS FileProvider / Resiliencia · Resuelto · 2026-12-13 · `scripts/receipt-sync/sync_receipts.py`

- **Contexto:** primera prueba real de `scripts/receipt-sync/sync_receipts.py --dry-run` sobre carpetas locales sincronizadas con iCloud Drive en macOS.
- **Síntoma:** `scan_watch_dirs()` abortó con `OSError: [Errno 11] Resource deadlock avoided` en `os.read(fd, 65536)`.
- **Evidencia:** en macOS (Darwin), `errno 11` es `EDEADLK`. iCloud Drive moderno (FileProvider) ya no crea solo archivos ocultos `.nombre.pdf.icloud`, sino archivos APFS regulares **sin bloques locales** marcados con el flag `SF_DATALESS` (`st_flags & 0x40000000`). Al abrir un archivo `SF_DATALESS` con `O_NONBLOCK` (puesto para evitar cuelgues ante FIFOs) y leerlo, FileProvider rechaza bloquear la descarga desde la nube con `EDEADLK`.
- **Causa raíz:** se mantuvo `O_NONBLOCK` activo después de comprobar `S_ISREG(st_mode)` y no se discriminaban archivos evictados históricos (`SF_DATALESS`) anteriores a `sinceDate`.
- **Comportamiento esperado:** proteger igual contra symlinks y FIFOs (`O_NOFOLLOW | O_NONBLOCK` al abrir + `fstat`), omitir archivos `SF_DATALESS` antiguos (`mtime < sinceDate - 35d`) sin forzar descargas masivas de iCloud, materializar de forma segura archivos `SF_DATALESS` recientes verificando el mismo `(st_dev, st_ino)`, y diferir limpio (`deferred`) si el Mac está offline.
- **Resolución:** tras `fstat` (`S_ISREG`), se omiten `SF_DATALESS` anteriores a `sinceDate - 35d`, se limpia `O_NONBLOCK` y ante `EDEADLK` se reabre en modo bloqueante validando `(st_dev, st_ino)` idéntico; si un archivo `SF_DATALESS` reciente sigue sin materializarse (`EDEADLK`), se contabiliza en `skippedDataless` (disparando `/usr/bin/brctl download` best-effort fuera de `--dry-run`) y **continúa** procesando los PDFs locales ya descargados sin bloquear la corrida ni avanzar `last-synced.hash`.
- **Lección:** en macOS con iCloud Drive moderno (FileProvider), ignorar `*.icloud` ya no alcanza: los archivos evictados son archivos regulares con `SF_DATALESS`, y `O_NONBLOCK` debe limitarse a la ventana previa a comprobar `S_ISREG`.

## OBS-018 — LibreSSL en macOS rechaza certificado autofirmado de Traefik sin `keyCertSign` como anchor de CA
Ingesta de comprobantes · Cliente Mac · TLS / Pinning · Resuelto · 2026-12-13 · `scripts/receipt-sync/sync_receipts.py`

- **Contexto:** primera corrida en vivo (sin `--dry-run`) del cliente `scripts/receipt-sync/sync_receipts.py` desde macOS (`/usr/bin/python3`, Python 3.9.6 / LibreSSL 2.8.3) hacia `https://budget-spin.ts.local/api/ingest/receipts`.
- **Síntoma:** el POST HTTPS falló en el handshake TLS con `[SSL: CERTIFICATE_VERIFY_FAILED] unable to get local issuer certificate`, pese a pasar el certificado público del servidor en `caCertPath`.
- **Evidencia:** inspeccionando el certificado con `openssl x509 -text -noout`, es autofirmado (`Issuer == Subject == CN=*.ts.local`), tiene `X509v3 Basic Constraints: critical CA:TRUE` pero `X509v3 Key Usage: critical Digital Signature, Key Encipherment` — **sin `keyCertSign`**. Bajo X.509 estricto en LibreSSL 2.8.3 (`ssl.PROTOCOL_TLS_CLIENT` + `load_verify_locations`), un certificado con extensión `Key Usage` que omite `keyCertSign` no puede validar ni siquiera su propia firma como trust anchor.
- **Causa raíz:** Traefik servía un certificado hoja autofirmado sin `keyCertSign`, y el cliente solo soportaba verificación de cadena CA (`caCertPath`).
- **Comportamiento esperado:** mantener TLS estricto (`TLSv1.2+`, SNI, verificación criptográfica fail-closed antes de emitir el `Authorization: Bearer`) sin desactivar verificación ni pedir `curl -k` ni cambiar certificados en producción.
- **Resolución:** se agregó soporte opt-in para `pinnedCertSha256` (digest SHA-256 en hex minúscula del DER del certificado hoja) en `scripts/receipt-sync/sync_receipts.py`: si se configuran `caCertPath` y `pinnedCertSha256` juntos se cruzan al cargar config; `PinnedTailscaleHTTPSConnection.connect()` valida `hmac.compare_digest(sha256(getpeercert(binary_form=True)), pinnedCertSha256)` inmediatamente después de `wrap_socket()` y cierra el socket lanzando `SSLCertVerificationError` antes de transmitir ningún byte HTTP si no coincide. Además, si `pinnedCertSha256` no se usa, el transporte exige fail-closed `CERT_REQUIRED + check_hostname`. Cubierto con pruebas de servidor TLS loopback real en `tests/operational/test_receipt_sync.py`.
- **Lección:** nunca relajar verificación TLS (`CERT_NONE` suelto) ante un certificado autofirmado de homelab: el pinning exacto del DER SHA-256 verificado fuera de banda es más estricto que confiar en una CA y funciona de forma determinista incluso con certificados hoja sin `keyCertSign`, siempre que el check ocurra dentro de `connect()` antes de escribir el header `Authorization`.

## OBS-019 — `os.walk` silenciaba `EPERM` de macOS TCC en `launchd`, borrando la caché local y ocultando alertas de `/bills`
Ingesta de comprobantes · Cliente Mac · macOS TCC / Fail-closed · Resuelto · 2026-12-13 · `scripts/receipt-sync/sync_receipts.py`, `scripts/receipt-sync/receipt_sync_launcher.swift`

- **Contexto:** tras cargar el `LaunchAgent` (`com.budgetspin.receipt-sync`) en macOS apuntando a `/usr/bin/python3` con `watchDirs` dentro de `~/Documents`, la corrida manual desde terminal había visto los PDFs y reportado alertas de parseo, pero al abrir `/bills` la alerta ya no aparecía.
- **Síntoma:** el log de `launchd` mostró una primera corrida `{"status": "ok", "batches": 1, "inserted": 0, ..., "parseFailures": {}}` seguida de `{"status": "unchanged"}` cada 60s, y `~/.local/state/budgetspin-receipts/synced-files.json` quedó en `{}` (2 bytes).
- **Evidencia:** las carpetas vigiladas viven en `~/Documents` (protegido por macOS TCC). La terminal ya tenía permiso de `Documents`, pero `/usr/bin/python3` lanzado por `launchd` no hereda ese permiso y recibe `EPERM`. Como `os.walk(base, followlinks=False)` usa `onerror=None` por defecto, ignoró el `PermissionError` y devolvió lista vacía; `run_sync` interpretó 0 archivos como "carpetas vaciadas", envió un lote vacío limpiando el aviso de `/bills`, podó `synced-files.json` a `{}` y fijó `last-synced.hash` en el hash vacío.
- **Causa raíz:** dos factores combinados: (1) `scan_watch_dirs()` no fallaba cerrado ante `EPERM`/`EACCES` ni directorios ausentes, y (2) ejecutar `/usr/bin/python3` directo desde `launchd` carece de identidad TCC para `~/Documents`.
- **Comportamiento esperado:** cualquier fallo de acceso (`EPERM`/`EACCES`, directorio ausente o symlink) en un `watchDir` debe abortar con error explícito (sin exponer rutas), salir con código 1, y nunca enviar un lote vacío ni sobreescribir `synced-files.json`/`last-synced.hash`. Además, conceder acceso solo a `Documents` (menor privilegio) en vez de dar Full Disk Access a todo `python3`.
- **Resolución:** (A) `scan_watch_dirs()` ahora verifica `os.lstat` + `os.listdir`, pasa `onerror` a `os.walk` y eleva `WatchDirError` ante `EPERM`/`EACCES` (incluyendo en `os.open`), cubierto con tests de regresión en `tests/operational/test_receipt_sync.py`. (B) Se incorporó `scripts/receipt-sync/receipt_sync_launcher.swift` para compilar una vez un bundle `.app` mínimo (`LSUIElement=true`, `NSDocumentsFolderUsageDescription`) con permiso TCC acotado únicamente a la carpeta `Documents`.
- **Lección:** en Python, `os.walk()` sin `onerror` es fail-open por diseño: ante macOS TCC o permisos rotos se ve idéntico a "el usuario borró todos los archivos". Todo escaneo de seguridad/sincronización que compara contra un hash de snapshot debe probar explícitamente el acceso (`lstat` + `listdir` + `onerror`) y fallar cerrado.



