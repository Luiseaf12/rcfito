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
El Quick Tunnel actual de Windows dirige su entrada limitada a la API Node
`rcfito-postgres-api` de Linux; esta accede por `pg-network` al PostgreSQL
existente. No requiere GoTrue, PostgREST ni Edge Functions Supabase. El prefijo
`/supabase` permanece como compatibilidad HTTP, sin servicios Supabase detrás.
La PC y su publicador/túnel siguen siendo necesarios para esta ruta de acceso.

| Fuente | Responsabilidad |
| --- | --- |
| [Bootstrap](../scripts/native-postgres-bootstrap.sql) | Credenciales/sesiones privadas y adaptación de auth.uid. |
| [Auth](../server/postgres-auth.mjs) | Login, renovación, cierre y altas atómicas. |
| [Datos](../server/postgres-data.mjs) | Tablas/columnas/RPC autorizadas, parámetros e identidad por transacción. |
| [HTTP](../server/postgres-server.mjs) | Origen, rutas, límites, frecuencia y configuración privada. |
| [Transporte](../src/data/postgres-client.ts) | Sesión nativa, renovación y operaciones del workspace. |
| [Compose](../compose.postgres.yaml) | Solo la nueva API, sin administrar PostgreSQL existente. |
| [Proxy](../infra/postgres/nginx-tunnel.conf) | Guardas y CORS conservados, con destino API nuevo. |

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

## Estado y evidencia

Implementación y ensayo aislado aprobados: 47 pruebas nuevas; 49 controles SQL y
71 HTTP sobre PostgreSQL 17.2 real con fixtures ficticios y puente de Sites.
Regresión completa 411/411, tipos y build aprobados. DOMPurify actualizado dentro
del rango existente para corregir una alerta heredada; auditoría npm sin alertas.

Ensayo: `.artifacts/native-qa/4b7450b5-e9c9-4f62-865a-eb305aebbcf4/receipt.json`.
Paquete privado: `.artifacts/native-auth/2026-12-14T18-15-27.393Z/`.
Instalación SQL aprobada en Linux: `provision-20261214T181629646450Z/receipt.json`
dentro del paquete remoto. Dos verificadores preservados, negocio/metadatos
previos iguales y resto de HBA intacto. API, publicación y control posterior
del corte siguen en verificación; no se presentan aún como terminados.

QA del candidato aislado: 411 pruebas de regresión, 47 nativas, tipos/build/checker y 49 SQL/71 HTTP aprobados; recibo privado nativo .artifacts/native-qa/9b5328fb-ef35-4845-a4ee-4eecec334de4/receipt.json. Navegador con fixtures: login admin/lector, recarga, logout, agrícola única, menús y URL directa bloqueada; móvil de 350 px sin overflow general. Sin cuentas ni escrituras ficticias en operación.
