# Backend PostgreSQL propio — RCF-052

## Alcance confirmado

Solicitud del Propietario del 2026-12-14: sustituir Supabase por la base
`rcfito` de `192.168.20.13`, conservando login y permisos, usando agentes.
Aclaraciones confirmadas: mantener la publicación actual de Sites y conservar
los datos cargados en RCF-051; no sincronizar otra vez el negocio desde la PC.
La copia verificada en RCF-051 es el punto de partida. Las contraseñas no se
solicitan ni se publican.

## Arquitectura y acceso

Sites conserva URL, audiencia, configuración IA cifrada y secreto existentes.
El navegador usa transporte nativo; Worker y CLI conservan sus rutas de proxy.
El [Quick Tunnel Linux](linux-tunnel.md) dirige su entrada limitada a la API
Node `rcfito-postgres-api`; esta accede por `pg-network` al PostgreSQL existente.
No requiere GoTrue, PostgREST ni Edge Functions Supabase. El prefijo
`/supabase` permanece como compatibilidad HTTP, sin servicios Supabase detrás.
Desde RCF-053, conector y publicador funcionan en Linux. Esta PC puede estar
apagada; su tarea y su grupo de túnel quedan detenidos para recuperación.

| Fuente | Responsabilidad |
| --- | --- |
| [Bootstrap](../scripts/native-postgres-bootstrap.sql) | Credenciales/sesiones privadas y adaptación de auth.uid. |
| [Auth](../server/postgres-auth.mjs) | Login, renovación, cierre y altas atómicas. |
| [Datos](../server/postgres-data.mjs) | Tablas/columnas/RPC autorizadas, parámetros e identidad por transacción. |
| [HTTP](../server/postgres-server.mjs) | Origen, rutas, límites, frecuencia y configuración privada. |
| [Transporte](../src/data/postgres-client.ts) | Sesión nativa, renovación y operaciones del workspace. |
| [Compose](../compose.postgres.yaml) | Solo la nueva API, sin administrar PostgreSQL existente. |
| [Proxy Linux](../infra/postgres/nginx-linux-tunnel.conf) | Guardas y CORS conservados, con destino API por la red Docker. |

Se conservan UUID, correos y verificadores bcrypt originales de las dos cuentas
copiadas. [El exportador privado](../scripts/native-auth-export.mjs) consulta solo
esas cuentas, sin copiar contraseñas ni sesiones. Las altas nuevas admiten
12–256 caracteres mediante bcrypt sobre SHA-256, separado del bcrypt heredado,
para evitar truncar entradas después de 72 bytes. Cada persona debe iniciar de
nuevo sesión tras el corte con su contraseña habitual; no se reutilizan JWT viejos.

Sesiones opacas: acceso de una hora y renovación máxima de siete días, con solo
hashes almacenados. Renovar rota tokens; cerrar revoca toda su familia, incluso
si una petición ya la renovó. Otras sesiones independientes permanecen vigentes.
Desactivar un perfil invalida inmediatamente acceso y renovación.

`rcfito_runtime` no tiene propiedad, superusuario, creación de bases/roles,
replicación ni BYPASSRLS. No puede leer hashes ni tablas de sesiones. Cada
operación fija un token con set_config local a su transacción; auth.uid verifica
hash, vencimiento, familia y perfil activo en tablas privadas. UUID, claims y
tokens de renovación no conceden identidad. Los logins SQL previos conservan
el mapa session_user. Las políticas y RPC mantienen administrador/lector,
agrícolas y menús; las altas completas son transaccionales y solo administrativas.
El transporte valida nombres contra listas explícitas y parametriza valores.

HBA agrega reglas exclusivas para runtime: TCP con SCRAM solo a rcfito, rechazo
de otras bases y de socket local. No revoca PUBLIC de bases ajenas. Conserva el
HBA anterior byte a byte tras el bloque añadido y recarga sin reiniciar PostgreSQL.

## Instalación y recuperación

[El provisionador](../scripts/native-postgres-provision.py) solo consulta por
defecto; --apply exige snapshot e insumos identificados por hash y ensayo aprobado.
Rechaza una instalación nativa previa o negocio distinto del snapshot. Antes de
modificar respalda rcfito en formato custom, valida el inventario y guarda HBA
y metadatos. Importa hashes por COPY y confirma igualdad exacta por UUID/correo,
verificador y algoritmo dentro de la transacción. Runtime queda NOLOGIN hasta
validar HBA. Su secreto aleatorio se guarda como archivo UID1000/modo600 y SQL
recibe un verificador SCRAM. No se lee el .env preexistente ni se incluyen
secretos en argumentos, imagen, navegador, Git o artefactos públicos.

El Compose nuevo usa un entorno explícito basado en
[runtime.env.example](../infra/postgres/runtime.env.example). La API publica
192.168.20.13:5401 para el proxy; conserva contenedor/volumen/puerto PostgreSQL.
Antes del corte probar runtime: rcfito aceptada; postgres, activos y
dbChatbotPassa rechazadas. --check es preflight previo y no sirve tras instalar.

No hay limpieza ni reintentos automáticos de instalaciones parciales. Conservar
diagnóstico y revisar estado antes de recuperar. Revertir una imagen no revierte
datos; conciliar nuevas escrituras antes de devolver el frontend al origen
anterior. Los servicios anteriores y respaldos se conservan para recuperación.

## Cambio privado de contraseña

La interfaz actual no ofrece cambio de contraseña. El operador puede usar
[native-user-password.py](../scripts/native-user-password.py) desde una terminal
SSH privada en el servidor. Sin `--apply` solo consulta la cuenta; con `--apply`
solicita la contraseña nueva dos veces sin mostrarla. Requiere Python 3.12 con
`crypt`/BLOWFISH y acceso al Docker local. No acepta contraseñas por argumentos,
variables de entorno, archivos ni tuberías.

```sh
ssh -t administrator@192.168.20.13 "python3 /home/administrator/rcfito-app/scripts/native-user-password.py --email cuenta@example.test --apply"
```

Sustituir el correo ficticio por la cuenta de RCFito. Usar entre 12 y 256
caracteres; los espacios cuentan y se conservan. La herramienta calcula
SHA-256/bcrypt antes de enviar únicamente el verificador a PostgreSQL. Cambia
una credencial en `rcfito`, conserva identidad, estado, perfil y asignaciones,
y revoca sus familias/sesiones en la misma transacción. Los bloqueos tienen
un tiempo límite; si no se confirma el resultado, comprobar la cuenta
antes de repetir. No reinicia servicios ni modifica otras bases.

Ambos sitios usan esa misma cuenta: el cambio afecta RCFito en el dominio nuevo
y en Sites. Después es necesario iniciar sesión de nuevo en cada origen. No
cambia la contraseña del proveedor de correo. La instalación del script no
cambia contraseñas: el Propietario elige y confirma la nueva desde su terminal.

El 2026-12-14 se instaló con modo 0700, comprobando SHA-256, el verificador de una
entrada sintética en memoria y la consulta de la cuenta en modo lectura. No se
ejecutó `--apply` sobre cuentas de operación desde el agente. Recibo local:
`.artifacts/public-verification/password-helper-installed.json`.

## Estado y evidencia

Implementación y ensayo aislado aprobados: 47 pruebas nuevas; 49 controles SQL y
71 HTTP sobre PostgreSQL 17.2 real con fixtures ficticios y puente de Sites.
Regresión previa 411/411, tipos y build aprobados. DOMPurify actualizado dentro
del rango existente para corregir una alerta heredada; auditoría npm sin alertas.

Ensayo: `.artifacts/native-qa/4b7450b5-e9c9-4f62-865a-eb305aebbcf4/receipt.json`.
Paquete privado: `.artifacts/native-auth/2026-12-14T18-15-27.393Z/`.
Instalación SQL aprobada en Linux: `provision-20261214T181629646450Z/receipt.json`
dentro del paquete remoto. Dos verificadores preservados, negocio/metadatos
previos iguales y resto de HBA intacto. Revisión independiente de fuente y
recibos sin bloqueantes. No se probaron contraseñas reales mediante GUI; se
comprobó igualdad exacta de sus verificadores y el mecanismo con fixtures.

## Corte publicado — 2026-12-14

Sites versión 52, fuente `10e2acb2027345779cf5c53e3f61af074b186910`, despliegue
`appgdep_6b20373c71dc8191be9f8094d74331d8`, resultado `succeeded` en
[RCFito](https://rcfito.paxxa.chatgpt.site), conservando audiencia pública y R2.
CI de esa fuente aprobada en rama y main: 411 pruebas de regresión, 47 nativas,
tipos/build/checker y 49 SQL/71 HTTP sobre PostgreSQL real aislado.
[CI nativa en main](https://github.com/Luiseaf12/rcfito/actions/runs/49362254178).

API Linux healthy con imagen `eljeque/rcfito-postgres-api:20840be93c50`, construida
desde `20840be93c50ba1103169004dc5b01e09a99d37f`; su código coincide con la fuente
publicada, cuya revisión posterior añadió solo rutas de arranque y controles.
Imagen y archivo transferido comprobados por hash y etiqueta OCI. Frontend
Docker y proxy de Windows actualizados y healthy; conector/publicador conservados.
Vite, Compose del túnel y configuración pública local usan también la API nativa
sin leer el entorno privado de Supabase para preparar el frontend.
Vite excluye del acceso HTTP y del watcher las carpetas privadas de este
checkout. Cuatro comprobaciones locales aprobaron frontend, módulo cliente,
rechazo 403 de un artefacto ficticio y salud PostgreSQL por el proxy nativo.

Conexiones reales con runtime: rcfito permitida; postgres, activos, dbChatbotPassa
y socket local rechazados. Sin token, identidad nula y cero agrícolas visibles;
lectura de verificadores denegada. 20 controles HTTPS del túnel y 9 de Sites
aprobados; salud publicada declara backend postgres y configuración mode postgres.
Se corrigió el control que consultaba un archivo antiguo de URL: ahora obtiene
el túnel activo, sin ocultar el fallo anterior.

38 recursos por destino comprobados en Sites y Docker. El HTML de Sites conserva
el contenido exacto del proyecto y se verifica separadamente el script JSD de
Cloudflare, con su huella fijada salvo ray/timestamp variables; los demás bytes
coinciden con el build. No se omite el control HTML ni se elimina esa protección.
Recibo: `.artifacts/native-publication/published-receipt.json`.

Navegador con fixtures: login admin/lector, recarga, logout, agrícola única,
menús y URL directa bloqueada; móvil 350 px sin overflow general. Inicio de la
publicación real abierto en navegador sin usar credenciales de personas. No se
crearon cuentas ficticias ni se recopiaron tablas de negocio en operación.
