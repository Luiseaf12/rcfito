# Túnel de Sites en Linux — RCF-053

## Alcance

Solicitud del Propietario del 2026-12-14: mantener ChatGPT Sites disponible con
esta PC apagada, trasladando conector y publicador a `192.168.20.13`. Conservar
la publicación, audiencia, credenciales, API y datos de `rcfito`. No modificar
los otros túneles, contenedores o bases del servidor.

## Arquitectura

Sites conserva su Worker y la ruta `/supabase`. El registro R2 sigue aceptando
solo destinos HTTPS Quick Tunnel y vence en 120 segundos. El nuevo runtime
Linux supervisa su propio proceso cloudflared y renueva el registro cada 30
segundos, usando exclusivamente la URL emitida por ese proceso. No monta el
socket Docker. Las credenciales se leen de un archivo privado, nunca de
argumentos o variables de entorno con sus valores.

[Compose Linux](../compose.tunnel-linux.yaml) contiene dos servicios nuevos:
`rcfito-linux-api-proxy` y `rcfito-linux-connector`. Solo el proxy se conecta a
`pg-network`, para alcanzar `rcfito-postgres-api:8081`; el conector solo comparte
la red dedicada del túnel. No hay puertos nuevos publicados. Nginx mantiene las
guardas de rutas/CORS y no expone administración de cuentas ni PostgreSQL.

Las imágenes base están fijadas por digest. Ambos servicios tienen
`restart: unless-stopped`; el Docker existente del servidor debe estar habilitado
al arranque. El runtime, sin privilegios y con raíz de solo lectura, termina si
muere su hijo para que Docker lo reinicie. Estado efímero y archivos
temporales viven en tmpfs. No se reinicia Docker ni el servidor compartido para
probar la instalación.

## Instalación y corte

Preparar una imagen del [runtime](../scripts/linux-tunnel-runtime.mjs) desde
[Dockerfile.tunnel](../infra/postgres/Dockerfile.tunnel). Transferir solo fuentes
necesarias e imagen identificada; verificar su hash en Linux. La configuración
operativa explícita parte de [tunnel.env.example](../infra/postgres/tunnel.env.example).

La configuración privada existente del publicador se transfiere por stdin SSH,
sin imprimirla ni rotarla. Directorio privado 0700 y archivo 0600/UID1000.
Conservar el original Windows para recuperación, sin dejar ambos publicadores
activos. Antes de la primera publicación Linux, pausar persistentemente la tarea
Windows mediante `scripts/tunnel-publisher-task.ps1 stop`. Su supervisor respeta
la pausa; deshabilitar además la tarea Windows. No volver a ejecutar `install`
salvo recuperación explícita.

Iniciar el Compose con su archivo de entorno explícito. No utilizar las acciones
`start/site-config` de `backend-tunnel.mjs`, que administran la instalación antigua
de Windows. Después de confirmar salud Linux, detener exclusivamente los dos
contenedores del proyecto Windows `rcfito-tunnel`; conservar datos y configuración.

## Verificación y recuperación

`npm run test:tunnel-linux` comprueba el runtime con fixtures, sin credenciales o
datos reales. `scripts/linux-tunnel-check.mjs` recibe explícitamente el estado
Linux y la configuración privada/pública; no consulta Docker de esta PC. Verifica
HTTPS, guardas y el proxy de Sites sin crear cuentas ni registros de negocio.

La aceptación requiere Windows pausado y su conector detenido, renovaciones
durante más de 120 segundos, y cambio de URL/registro tras reiniciar únicamente
el conector Linux. Comprobar políticas de reinicio, estado healthy y ausencia de
cambios en identidades/inicios/reinicios de los contenedores preexistentes.
Un reinicio de contenedor no demuestra un reinicio completo del servidor.

Para recuperar Windows, detener primero el conector Linux. Validar que el proxy
Windows continúa apuntando a la misma API nativa, arrancar solo su grupo y
reanudar explícitamente su publicador. Nunca mantener dos escritores del registro.

Quick Tunnel cambia de dirección al reconstruirse y no garantiza disponibilidad;
el publicador adapta Sites sin republicar el frontend. Se conserva el servicio
gratuito existente. [Límites oficiales](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).

## Estado y evidencia

Corte completado el 2026-12-14. Sites conserva versión 52, URL y audiencia
pública; no fue necesario reconstruir ni republicar su frontend. Imagen
`eljeque/rcfito-linux-tunnel:8212aa1cc5af`, fuente
`8212aa1cc5af6d27d112c0304740a9f5d931e182`, cloudflared 2026.10.7. Archivo
transferido comprobado por SHA-256 y revisión OCI.

22/22 pruebas aprobadas en Linux, incluidas las de permisos privados; Windows
aprobó 21 y omitió solo esa comprobación exclusiva de Linux. CI de implementación
aprobó también 411 pruebas de regresión, 47 nativas, tipos/build/checker y
49 SQL/71 HTTP aislados. [CI de implementación](https://github.com/Luiseaf12/rcfito/actions/runs/49368512233).

Las 29 comprobaciones reales (9 Sites/20 HTTPS) se ejecutaron desde Linux, tanto
antes como después del reinicio del conector. Con el publicador Windows pausado,
su tarea deshabilitada y sus dos contenedores detenidos, se observaron renovaciones
y salud durante 138 segundos: la última renovación ocurrió más de 120 segundos
después del paro. Reiniciar únicamente el conector Linux produjo otro proceso,
URL distinta y registro renovado automáticamente; las 29 comprobaciones volvieron
a aprobar sin publicar otra versión de Sites. No se crearon cuentas ni datos.

Los dos servicios Linux están healthy, sin puertos publicados, raíz de solo
lectura, UID1000, capacidades retiradas y secreto 0600/UID1000. Docker está
habilitado al arranque; ambos tienen política unless-stopped. Se probó reinicio
del conector, no un reinicio completo del servidor compartido ni apagado físico
de esta PC. La prueba de independencia detuvo sus servicios de conexión.

Las identidades, inicios, conteos de reinicio y ejecución de los 27 contenedores
preexistentes permanecieron idénticos. PostgreSQL/API y los otros túneles no se
reiniciaron ni modificaron; no hubo importación ni migración de datos. Revisión
independiente de código y recibos sin bloqueantes.

Recibos locales sin secretos en `.artifacts/linux-tunnel/`: `initial.json`,
`independence.json`, `post-restart.json`, `server-before.json`,
`server-after.json` y `services.json`. La configuración privada permanece fuera
de Git e imágenes, en la carpeta de operación del servidor.
